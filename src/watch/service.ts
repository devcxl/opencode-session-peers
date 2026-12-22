/**
 * The watchdog application: the one place a watch use case is performed.
 *
 * Tool actions, the RPC surface and the `/peers-watch` command all call this
 * object; none of them re-implements validation, ownership or state changes.
 * The application owns the lazy ledger handle, maps ledger failures to the
 * public failure codes, and supplies the text a normal model context may carry.
 */

import {
  CORRECTION_UNAVAILABLE_REASON,
  DELEGATION_UNAVAILABLE_REASON,
  WATCH_CORRECTION_DEFAULT_POLICY,
  WATCH_CORRECTION_TERMS,
  isCorrectionAttemptOpen,
  readGoal,
  readIdentifier,
  type Checked,
  type WatchActivityView,
  type WatchAlertRecord,
  type WatchAlertsView,
  type WatchEvidence,
  type WatchObservationView,
  type WatchFailure,
  type WatchFailureCode,
  type WatchCorrectionPolicy,
  type WatchMode,
  type WatchReportKind,
  type WatchTaskRecord,
  type WatchTaskView,
} from "../domain/watch.ts"
import {
  delegationEnrollmentGate,
  delegationGrantGate,
  readDelegationMode,
  readDelegationScope,
  WATCH_DELEGATION_TERMS,
  type DelegatedChildRecord,
  type DelegationChallenge,
  type DelegationGrantRecord,
  type DelegationStopReason,
  type DelegatedTaskLink,
} from "./delegation.ts"
import { delegatedChildView, delegationGrantView, type WatchDelegationView } from "./delegation-view.ts"
import type { DelegatedAuthorityCheck, DelegationAuthority } from "./delegation-authority.ts"
import type { CorrectionExecutorAuthority } from "./executor.ts"
import {
  openWatchLedger,
  type CorrectionGrantChallenge,
  type DelegatedRecoveryChallengeRecord,
  type ParentCascadeChallengeRecord,
  type RecoveryChallengeRecord,
  type RecoveryFacts,
  type UpsertWatchAlertInput,
  type WatchLedger,
  type WatchLedgerErrorCode,
} from "./ledger.ts"
import {
  recoveryGate,
  recoveryTermsDigest,
  WATCH_RECOVERY_TERMS,
  type RecoveryGateResult,
  type RecoveryHostFacts,
  type RecoveryIntent,
  type RecoveryScopeFacts,
  type RecoveryStopReason,
} from "./recovery.ts"
import {
  RECOVERY_CHILD_LIMIT,
  RECOVERY_SOURCE_GRANT_LIMIT,
  type RecoveryCascadeChildView,
  type RecoveryReviewView,
  type RecoverySourceGrantView,
} from "./recovery-contract.ts"
import type { RecoveryEvidence } from "./recovery-evidence.ts"
import { WATCH_DELEGATED_RECOVERY_TERMS, WATCH_PARENT_CASCADE_TERMS } from "./delegation-recovery.ts"
import { watchAlertView, watchCapability, watchControls, watchTaskView } from "./view.ts"

export interface WatchOutcome {
  readonly ok: boolean
  readonly task: WatchTaskView | null
  readonly capability: ReturnType<typeof watchCapability>
  readonly controls: ReturnType<typeof watchControls>
  /** Persisted alerts for the task, including resolved history and real availability. */
  readonly alerts: WatchAlertsView
  readonly failure: WatchFailure | null
  readonly created: boolean
  readonly duplicate: boolean
  readonly changed: boolean
}

/** The observer's current reading, injected into the public payload. */
export interface WatchObservationSource {
  observationFor(taskID: string): WatchObservationView | null
  activityFor(taskID: string): WatchActivityView | null
  /** Re-sample the current session/permissions/waits before a final decision. */
  refresh(taskID: string): Promise<WatchObservationView | null>
}

export interface WatchReceiptOutcome {
  readonly ok: boolean
  readonly task: WatchTaskView | null
  readonly capability: ReturnType<typeof watchCapability>
  readonly controls: ReturnType<typeof watchControls>
  readonly alerts: WatchAlertsView
  readonly failure: WatchFailure | null
  readonly continuePermit: boolean
  readonly duplicate: boolean
  readonly seen: boolean
  readonly refusalReason: string | null
}

export interface WatchGrantOutcome {
  readonly ok: boolean
  /** Only the prepare response carries the opaque challenge. */
  readonly challenge: CorrectionGrantChallenge | null
  readonly task: WatchTaskView | null
  readonly capability: ReturnType<typeof watchCapability>
  readonly controls: ReturnType<typeof watchControls>
  readonly failure: WatchFailure | null
}

/**
 * A controlled responsibility-recovery result. Only prepare carries the raw
 * challenge; view/confirm payloads keep it null. The review is what the caller
 * shows a person; it is not an authority claim.
 */
export type WatchRecoveryChallenge =
  | RecoveryChallengeRecord
  | DelegatedRecoveryChallengeRecord
  | ParentCascadeChallengeRecord

export interface WatchRecoveryOutcome {
  readonly ok: boolean
  readonly challenge: WatchRecoveryChallenge | null
  readonly task: WatchTaskView | null
  readonly capability: ReturnType<typeof watchCapability>
  readonly controls: ReturnType<typeof watchControls>
  readonly review: RecoveryReviewView | null
  readonly missingEvidence: string | null
  readonly failure: WatchFailure | null
}

/** Fresh location/scope plus an optional verified observation adapter. */
export interface WatchRecoveryPort {
  readonly scope: (sessionID: string) => Promise<RecoveryScopeFacts | null>
  /** Fresh one-hop parent and directory facts; never a cached link. */
  readonly sessionFacts?: (sessionID: string) => Promise<{
    readonly parentID: string | null
    readonly directory: string
  } | null>
  /**
   * Fresh typed evidence from the host observation + permission/ask reads.
   * Production has no verified runtime tuple until the host lane is wired.
   */
  readonly evidence?: (input: {
    readonly sessionID: string
    readonly taskID: string
  }) => Promise<RecoveryEvidence>
}

/** The independent controlled delegation review; no model tool can reach it. */
export interface WatchDelegationGrantOutcome {
  readonly ok: boolean
  readonly challenge: DelegationChallenge | null
  readonly grant: ReturnType<typeof delegationGrantView> | null
  readonly task: WatchTaskView | null
  readonly capability: ReturnType<typeof watchCapability>
  readonly controls: ReturnType<typeof watchControls>
  readonly review: {
    readonly delegationTerms: string
    readonly correctionTerms: string
    readonly deploymentRequired: boolean
    /** True only for a limited grant, which derives the child correction grant. */
    readonly derivesCorrectionGrant: boolean
  }
  readonly failure: WatchFailure | null
}

/** The typed fresh verdict a parent/executor must await before a delegated action. */
export interface DelegatedAuthorityVerdict {
  readonly required: boolean
  readonly allowed: boolean
  readonly reason: string | null
  readonly check: DelegatedAuthorityCheck | null
}

export interface WatchLedgerStatus {
  readonly available: boolean
  /** The exact cause when the ledger is not usable; `null` when it is. */
  readonly reason: string | null
  /** Facts read from the actual embedded runtime, never from an external Bun. */
  readonly sqliteVersion: string | null
  readonly journalMode: string | null
  readonly synchronous: number | null
  readonly busyTimeoutMs: number | null
  readonly filesystem: string | null
  readonly appVersion: string | null
  readonly platform: string | null
  readonly arch: string | null
}

export interface WatchApplication {
  status(): WatchLedgerStatus
  show(input: { readonly sessionID: string; readonly taskID?: string }): WatchOutcome
  enroll(input: {
    readonly callerSessionID: string
    readonly requestID: string
    readonly goal: string
    readonly targetSessionID?: string
    readonly mode?: WatchMode | string
  }): WatchOutcome
  report(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly reportID: string
    readonly kind: WatchReportKind
    readonly evidence: WatchEvidence
  }): WatchOutcome
  /** Enroll one host-verified direct child under an active controlled delegation grant. */
  delegate(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly targetSessionID: string
    readonly requestID: string
    readonly goal: string
    readonly mode?: WatchMode | string
    readonly expectedVersion: number
  }): Promise<WatchOutcome>
  /** Controlled-surface delegation review; never a model tool path. */
  prepareDelegationGrant(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedVersion: number
    readonly targetSessionID: string
    readonly mode: WatchMode | string
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchDelegationGrantOutcome>
  confirmDelegationGrant(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedVersion: number
    readonly generation: number
    readonly targetSessionID: string
    readonly mode: WatchMode | string
    readonly scopeDirectory: string
    readonly scopePeerScope: string
    readonly termsDigest: string
    readonly challenge: string
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchDelegationGrantOutcome>
  revokeDelegationGrant(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly targetSessionID: string
    readonly expectedVersion: number
  }): Promise<WatchDelegationGrantOutcome>
  /** The parent's active, read-only child view. It never prompts. */
  delegationView(input: {
    readonly sessionID: string
    readonly parentTaskID: string
  }): Promise<WatchDelegationView>
  /**
   * Fresh delegated authority for a reserve/claim/receipt caller. A self task
   * needs no check; a delegated task with no helper is refused, not opened.
   */
  checkDelegatedAuthority(taskID: string): Promise<DelegatedAuthorityVerdict>
  control(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly operation: "pause" | "end"
  }): WatchOutcome
  ack(input: { readonly callerSessionID: string; readonly alertID: string }): WatchOutcome
  /** The executing session's receipt for one known correction attempt. */
  receipt(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly attemptID: string
    readonly correlation: string
  }): Promise<WatchReceiptOutcome>
  /** The one serial executor's ledger authority; absent when the ledger is unavailable. */
  correctionAuthority(): CorrectionExecutorAuthority | undefined
  /** Synchronously close mutations before waiting for in-flight executor work. */
  beginClosing(): void
  /** Synchronous closing state for post-await fences. */
  isClosing(): boolean
  /** Wait bounded for tracked delegation/receipt operations. */
  settled(timeoutMs?: number): Promise<{
    readonly drained: boolean
    readonly timedOut: boolean
    readonly pending: number
  }>
  /** Resolve when every tracked async application call really ends. */
  whenSettled(): Promise<void>
  /** Internal task-stop participant: synchronously fence related mutations. */
  fenceTaskForStop(input: {
    readonly taskID: string
    readonly ownerActivation: string
    readonly generation: number
  }): { readonly ok: boolean; readonly reason: string | null }
  /** Wait only for already-tracked mutations related to this task. */
  settleTaskForStop(
    taskID: string,
    timeoutMs?: number,
  ): Promise<{ readonly drained: boolean; readonly timedOut: boolean; readonly pending: number }>
  /** Controlled TUI grant review/confirmation; never a model tool path. */
  prepareGrant(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly deployment: "single-host-same-location"
  }): WatchGrantOutcome
  confirmGrant(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly generation: number
    readonly termsDigest: string
    readonly challenge: string
    readonly deployment: "single-host-same-location"
  }): WatchGrantOutcome
  downgradeGrant(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
  }): WatchGrantOutcome
  /** Read-only controlled review; no nonce, no mutation, no model path. */
  viewRecovery(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  /** Prepare one private challenge for this instance as the explicit new owner. */
  prepareRecovery(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  /** Consume the reviewed challenge in one ledger transaction. */
  confirmRecovery(input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly challenge: string
    readonly termsDigest: string
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  viewDelegatedRecovery(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly childTaskID: string
    readonly expectedChildVersion?: number
    readonly expectedParentVersion?: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  prepareDelegatedRecovery(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly childTaskID: string
    readonly expectedVersion: number
    readonly expectedParentVersion: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  confirmDelegatedRecovery(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly childTaskID: string
    readonly expectedVersion: number
    readonly expectedParentVersion: number
    readonly challenge: string
    readonly termsDigest: string
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  viewParentCascade(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedParentVersion?: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  prepareParentCascade(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedVersion: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  confirmParentCascade(input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedVersion: number
    readonly challenge: string
    readonly termsDigest: string
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<WatchRecoveryOutcome>
  /** Tasks the observer may sample; empty when the ledger is unavailable. */
  liveTasks(): readonly WatchTaskRecord[]
  upsertAlert(input: UpsertWatchAlertInput): { readonly alert: WatchAlertRecord; readonly created: boolean; readonly escalated: boolean } | undefined
  resolveAlert(input: { readonly taskId: string; readonly dedupeKey: string; readonly at: number }): boolean
  /** Active alerts for one task; empty when none or the ledger cannot answer. */
  alertsFor(taskID: string): WatchAlertsView
  /**
   * The line to append to a normal model context, or `undefined` when this
   * session has no local task that should hear from the watchdog. This never
   * prompts, and a session served by another location gets nothing.
   */
  notificationFor(sessionID: string): Promise<string | undefined>
  dispose(): void
}

export interface WatchApplicationOptions {
  /** The fixed plugin-owned path. The caller never accepts this from a model. */
  readonly ledgerPath: string
  /** This plugin instance's activation; enrollment records it, a reload does not adopt it. */
  readonly activationID: string
  /** Public host identity; used for the capability/runtime gates, not ownership. */
  readonly runtime?: {
    readonly appName: string
    readonly appVersion: string
    readonly platform: string
    readonly arch: string
  }
  readonly now?: () => number
  /** The effective bounded-attempt policy; defaults to the documented values. */
  readonly policy?: WatchCorrectionPolicy
  /** Test seam for the ledger's runtime gate; production leaves it undefined. */
  readonly sqliteVersion?: string
  /** A successful mutation happened; the RPC surface may nudge its readers. */
  readonly onChanged?: () => void
  /**
   * A committed pause fences that task before the UI nudge. The returned promise
   * is the task-local drain; it is tracked for `settled` but never awaits a
   * global consumer or closes the application.
   */
  readonly onTaskPaused?: (task: WatchTaskRecord) => void | Promise<unknown>
  /**
   * Whether this location still serves the session. The normal-context notice
   * must not read a machine-wide task from another directory.
   */
  readonly sessionAtLocation?: (sessionID: string) => Promise<boolean>
  /** The observer's current reading for the gate; absent before the observer starts. */
  readonly observationFor?: (taskID: string) => WatchObservationView | null
  /**
   * Fresh delegated-child checks; absent means a delegated action is refused.
   * A factory receives the application's own ledger handle, so a caller does
   * not open a second authority database or pass a stale handle.
   */
  readonly delegation?:
    | DelegationAuthority
    | ((ledger: Pick<WatchLedger, "delegatedAuthority">) => DelegationAuthority)
  /**
   * Fresh scope plus the optional verified observation source. Omitted in
   * production until the host lane provides a verified runtime tuple; the
   * controlled view then reports the missing fact instead of faking readiness.
   */
  readonly recoveryPort?: () => WatchRecoveryPort
}

interface LedgerState {
  readonly ledger?: WatchLedger
  readonly failure?: { readonly code: WatchLedgerErrorCode; readonly detail: string }
}

export function createWatchApplication(options: WatchApplicationOptions): WatchApplication {
  let state: LedgerState | undefined
  let closing = false
  let closed = false
  const inFlight = new Set<Promise<unknown>>()
  const track = <T>(promise: Promise<T>): Promise<T> => {
    const tracked = promise.then(
      (value) => value,
      (error) => {
        throw error
      },
    ).finally(() => {
      inFlight.delete(tracked)
    })
    inFlight.add(tracked)
    return tracked
  }

  const taskOperationRuns = new Map<string, Set<Promise<unknown>>>()
  interface ServiceFenceParticipant {
    readonly ownerActivation: string
    readonly generation: number
  }
  interface ServiceRootFence {
    readonly rootTaskID: string
    readonly rootOwnerActivation: string
    readonly rootGeneration: number
    readonly participants: Map<string, ServiceFenceParticipant>
    relations: "known" | "unknown"
    /** Monotonic per-root stop duty; every fenceTaskForStop call advances it. */
    dutyRevision: number
    /** A committed parent cascade retires only this derived parent association. */
    cascadeRetirement?: {
      readonly parentID: string
      readonly parentOwnerActivation: string
      readonly parentGeneration: number
    }
  }
  const taskServiceFences = new Map<string, ServiceRootFence>()
  const trackTaskOperation = <T>(taskIDs: readonly string[], promise: Promise<T>): Promise<T> => {
    const tracked = promise.finally(() => {
      for (const taskID of new Set(taskIDs)) {
        const runs = taskOperationRuns.get(taskID)
        runs?.delete(tracked)
        if (runs !== undefined && runs.size === 0) taskOperationRuns.delete(taskID)
      }
    })
    for (const taskID of new Set(taskIDs)) {
      const runs = taskOperationRuns.get(taskID) ?? new Set<Promise<unknown>>()
      runs.add(tracked)
      taskOperationRuns.set(taskID, runs)
    }
    return tracked
  }
  interface RelatedTaskResult {
    readonly ok: true
    readonly ids: readonly string[]
  }
  type RelatedTasks = RelatedTaskResult | { readonly ok: false; readonly reason: string }
  const relatedTaskIDs = (taskID: string): RelatedTasks => {
    const ids = new Set<string>([taskID])
    const current = ensure()
    if (current.ledger === undefined) {
      return { ok: false, reason: "the watch ledger is unavailable while resolving related tasks" }
    }
    const link = current.ledger.delegatedTaskLink(taskID)
    if (!link.ok) return { ok: false, reason: `the delegated link is unreadable: ${link.code}: ${link.detail}` }
    if (link.value !== null) ids.add(link.value.parentTaskID)
    const children = current.ledger.listDelegatedChildren(taskID)
    if (!children.ok) {
      return { ok: false, reason: `the delegated children are unreadable: ${children.code}: ${children.detail}` }
    }
    for (const child of children.value) ids.add(child.task.taskID)
    return { ok: true, ids: [...ids] }
  }
  const isTaskServiceFenced = (related: RelatedTasks, originTaskID?: string): boolean => {
    if (!related.ok) return true
    const current = ensure()
    const ledger = current.ledger
    if (ledger === undefined) return true
    let originTask: WatchTaskRecord | null | undefined
    const committedParent = (root: ServiceRootFence): boolean => {
      if (originTaskID === undefined) return false
      const retirement = root.cascadeRetirement
      if (retirement === undefined || retirement.parentID !== originTaskID) return false
      if (root.rootTaskID === originTaskID || root.relations !== "known") return false
      if (originTask === undefined) {
        const facts = ledger.recoveryFacts(originTaskID)
        originTask = facts.ok ? facts.value.task : null
      }
      return (
        originTask !== null &&
        originTask !== undefined &&
        originTask.watchState === "active" &&
        originTask.ownerActivation === retirement.parentOwnerActivation &&
        originTask.generation === retirement.parentGeneration
      )
    }
    for (const root of [...taskServiceFences.values()]) {
      const facts = ledger.recoveryFacts(root.rootTaskID)
      if (!facts.ok) {
        // A root read failure is unknown; never treat it as unfenced.
        return true
      }
      if (
        facts.value.task.ownerActivation !== root.rootOwnerActivation ||
        facts.value.task.generation !== root.rootGeneration
      ) {
        // Only a successful read of the root task itself invalidates the root.
        taskServiceFences.delete(root.rootTaskID)
        continue
      }
      if (root.relations === "unknown") {
        // Without complete relations we cannot prove the query task is foreign.
        return true
      }
      if (!related.ids.some((taskID) => root.participants.has(taskID))) continue
      // Only an exact committed cascade may retire the derived parent
      // association of that child's own root for parent-origin operations.
      if (committedParent(root)) continue
      return true
    }
    return false
  }
  /**
   * The parent cascade needs the parent's own pause root plus every reviewed
   * child's own pause root, all current and closed/quiesced. It never accepts
   * an unknown relation, a foreign root touching this set, or a held task
   * operation. A fresh instance with no in-memory roots still relies on the
   * ledger stop proofs read inside the transaction.
   */
  const isDelegatedParentCascadeReady = (parentID: string): boolean => {
    if (closing || closed) return false
    const related = relatedTaskIDs(parentID)
    if (!related.ok || related.ids.length === 0) return false
    const current = ensure()
    if (current.ledger === undefined) return false
    const relatedSet = new Set(related.ids)
    for (const id of related.ids) {
      if ((taskOperationRuns.get(id)?.size ?? 0) > 0) return false
    }
    let ownParent: ServiceRootFence | undefined
    const ownChildren = new Map<string, ServiceRootFence>()
    for (const root of [...taskServiceFences.values()]) {
      const facts = current.ledger.recoveryFacts(root.rootTaskID)
      if (!facts.ok) return false
      if (
        facts.value.task.ownerActivation !== root.rootOwnerActivation ||
        facts.value.task.generation !== root.rootGeneration
      ) {
        taskServiceFences.delete(root.rootTaskID)
        continue
      }
      if (root.relations === "unknown") return false
      if (root.rootTaskID === parentID) {
        if (!root.participants.has(parentID)) return false
        for (const id of related.ids) {
          if (!root.participants.has(id)) return false
        }
        ownParent = root
        continue
      }
      if (![...related.ids].some((id) => root.participants.has(id))) continue
      if (!relatedSet.has(root.rootTaskID)) return false
      if (!root.participants.has(root.rootTaskID) || !root.participants.has(parentID)) return false
      if (ownChildren.has(root.rootTaskID)) return false
      ownChildren.set(root.rootTaskID, root)
    }
    for (const root of ownParent === undefined ? [...ownChildren.values()] : [ownParent, ...ownChildren.values()]) {
      const facts = current.ledger.recoveryFacts(root.rootTaskID)
      if (!facts.ok) return false
      if (
        facts.value.stop.state !== "quiesced" ||
        facts.value.stop.closedAt === null ||
        facts.value.stop.ownerActivation !== root.rootOwnerActivation ||
        facts.value.stop.generation !== root.rootGeneration
      ) {
        return false
      }
    }
    return true
  }

  interface CascadeRootDuty {
    readonly rootTaskID: string
    readonly rootOwnerActivation: string
    readonly rootGeneration: number
    readonly relations: "known" | "unknown"
    readonly dutyRevision: number
  }
  interface CascadeDutySnapshot {
    readonly relatedIDs: readonly string[]
    readonly roots: readonly CascadeRootDuty[]
  }
  /**
   * Captures the stop duties that can affect this parent cascade. A repeat
   * pause of an already-paused child keeps the ledger version and old quiesced
   * proof, so the duty revision is the only signal that a new retry began while
   * a confirm was awaiting fresh evidence.
   */
  const captureCascadeDutySnapshot = (parentID: string): CascadeDutySnapshot | null => {
    const related = relatedTaskIDs(parentID)
    if (!related.ok) return null
    const relatedIDs = [...related.ids].sort()
    const relatedSet = new Set(relatedIDs)
    const roots: CascadeRootDuty[] = []
    for (const root of taskServiceFences.values()) {
      // An unknown relation cannot be proven foreign; a late unknown root must
      // fail the final review even when it shares no participant with this set.
      if (root.relations === "unknown") return null
      if (!relatedSet.has(root.rootTaskID) && !relatedIDs.some((id) => root.participants.has(id))) {
        continue
      }
      roots.push({
        rootTaskID: root.rootTaskID,
        rootOwnerActivation: root.rootOwnerActivation,
        rootGeneration: root.rootGeneration,
        relations: root.relations,
        dutyRevision: root.dutyRevision,
      })
    }
    roots.sort((left, right) => left.rootTaskID.localeCompare(right.rootTaskID))
    return { relatedIDs, roots }
  }
  const sameCascadeDutySnapshot = (
    before: CascadeDutySnapshot,
    after: CascadeDutySnapshot | null,
  ): boolean => {
    if (after === null) return false
    if (
      before.relatedIDs.length !== after.relatedIDs.length ||
      before.relatedIDs.some((id, index) => id !== after.relatedIDs[index])
    ) {
      return false
    }
    if (before.roots.length !== after.roots.length) return false
    return before.roots.every((root, index) => {
      const next = after.roots[index]
      return (
        next !== undefined &&
        root.rootTaskID === next.rootTaskID &&
        root.rootOwnerActivation === next.rootOwnerActivation &&
        root.rootGeneration === next.rootGeneration &&
        root.relations === next.relations &&
        root.dutyRevision === next.dutyRevision
      )
    })
  }

  /**
   * Runs only after a committed cascade returned the exact child snapshot.
   * It marks a child's own root so parent-origin checks may ignore that root's
   * derived parent association. The root and the child participant stay; a new
   * or retried child fence clears the marker. An absent or mismatched root is
   * left fenced (no rollback, no fabricated proof).
   */
  const retireCascadeChildRoots = (
    parent: WatchTaskRecord,
    children: readonly WatchTaskRecord[],
    reviewed: CascadeDutySnapshot,
  ): void => {
    if (parent.watchState !== "active") return
    for (const child of children) {
      const root = taskServiceFences.get(child.taskID)
      if (root === undefined) continue
      const reviewedRoot = reviewed.roots.find((entry) => entry.rootTaskID === child.taskID)
      if (reviewedRoot === undefined || reviewedRoot.dutyRevision !== root.dutyRevision) continue
      if (root.rootTaskID !== child.taskID || root.relations !== "known") continue
      if (root.rootOwnerActivation !== child.ownerActivation || root.rootGeneration !== child.generation) continue
      if (!root.participants.has(parent.taskID)) continue
      root.cascadeRetirement = {
        parentID: parent.taskID,
        parentOwnerActivation: parent.ownerActivation,
        parentGeneration: parent.generation,
      }
    }
  }
  /**
   * Ordinary resume is the only mutation allowed through a still-current pause
   * fence, and only after that pause wrote a closed quiescence proof. The
   * wrapper calls this before tracking itself, so the resume's own promise does
   * not self-block. A root owned by a parent/sibling is never bypassed here.
   */
  const isTaskServiceFenceResumeReady = (taskID: string): boolean => {
    if (closing || closed) return false
    const related = relatedTaskIDs(taskID)
    if (!related.ok || related.ids.length !== 1) return false
    const current = ensure()
    if (current.ledger === undefined) return false
    if ((taskOperationRuns.get(taskID)?.size ?? 0) > 0) return false
    let ownRoot: ServiceRootFence | undefined
    for (const root of [...taskServiceFences.values()]) {
      const facts = current.ledger.recoveryFacts(root.rootTaskID)
      if (!facts.ok) return false
      if (
        facts.value.task.ownerActivation !== root.rootOwnerActivation ||
        facts.value.task.generation !== root.rootGeneration
      ) {
        taskServiceFences.delete(root.rootTaskID)
        continue
      }
      if (root.relations === "unknown") return false
      if (!root.participants.has(taskID)) continue
      if (root.rootTaskID !== taskID) return false
      ownRoot = root
    }
    if (ownRoot === undefined) return true
    const facts = current.ledger.recoveryFacts(taskID)
    if (!facts.ok) return false
    return (
      facts.value.stop.state === "quiesced" &&
      facts.value.stop.closedAt !== null &&
      facts.value.stop.ownerActivation === ownRoot.rootOwnerActivation &&
      facts.value.stop.generation === ownRoot.rootGeneration
    )
  }
  /**
   * A delegated child recovery may pass only its own closed/quiesced root. The
   * parent participant inside that root is derived state and must not be
   * mistaken for the parent's own pause root. Any parent root that contains the
   * child, a sibling root that somehow contains it, or an unknown root refuses.
   */
  const isDelegatedChildRecoveryReady = (parentID: string, childID: string): boolean => {
    if (closing || closed) return false
    const related = relatedTaskIDs(childID)
    if (!related.ok || related.ids.length !== 2) return false
    if (!related.ids.includes(parentID) || !related.ids.includes(childID)) return false
    const current = ensure()
    if (current.ledger === undefined) return false
    if ((taskOperationRuns.get(childID)?.size ?? 0) > 0) return false
    let ownRoot: ServiceRootFence | undefined
    for (const root of [...taskServiceFences.values()]) {
      const facts = current.ledger.recoveryFacts(root.rootTaskID)
      if (!facts.ok) return false
      if (
        facts.value.task.ownerActivation !== root.rootOwnerActivation ||
        facts.value.task.generation !== root.rootGeneration
      ) {
        taskServiceFences.delete(root.rootTaskID)
        continue
      }
      if (root.relations === "unknown") return false
      if (root.rootTaskID === childID) {
        if (!root.participants.has(childID) || !root.participants.has(parentID)) return false
        ownRoot = root
        continue
      }
      if (root.participants.has(childID)) return false
    }
    if (ownRoot === undefined) return true
    const facts = current.ledger.recoveryFacts(childID)
    if (!facts.ok) return false
    return (
      facts.value.stop.state === "quiesced" &&
      facts.value.stop.closedAt !== null &&
      facts.value.stop.ownerActivation === ownRoot.rootOwnerActivation &&
      facts.value.stop.generation === ownRoot.rootGeneration
    )
  }

  const ensure = (): LedgerState => {
    if (state !== undefined) return state
    if (closed) {
      state = { failure: { code: "io_error", detail: "the watch application has been disposed" } }
      return state
    }
    const opened = openWatchLedger({
      path: options.ledgerPath,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sqliteVersion === undefined ? {} : { sqliteVersion: options.sqliteVersion }),
    })
    state = opened.ok
      ? { ledger: opened.ledger }
      : { failure: { code: opened.code, detail: opened.detail } }
    return state
  }

  const capabilityFor = (task: WatchTaskView | null) =>
    watchCapability(task?.mode ?? "alert", task?.correction.actual ?? "unavailable")

  const alertsFor = (taskID: string): WatchAlertsView => {
    const current = ensure()
    if (current.ledger === undefined) {
      const reason = `${current.failure?.code ?? "ledger_error"}: ${current.failure?.detail ?? "unknown"}`
      return emptyWatchAlerts(false, reason)
    }
    const listed = current.ledger.alerts(taskID)
    if (!listed.ok) return emptyWatchAlerts(false, `${listed.code}: ${listed.detail}`)
    return {
      items: listed.value.alerts.map(watchAlertView),
      unread: listed.value.unread,
      total: listed.value.total,
      active: listed.value.active,
      truncated: listed.value.truncated,
      available: true,
      reason: null,
    }
  }

  const taskView = (
    record: WatchTaskRecord,
    ledger: WatchLedger,
  ): { readonly view: WatchTaskView } | { readonly failure: WatchFailure } => {
    const snapshot = ledger.correction(record.taskID)
    if (!snapshot.ok) return { failure: mapLedgerFailure(snapshot.code, snapshot.detail) }
    return {
      view: watchTaskView(
        record,
        options.activationID,
        snapshot.value,
        {
          appVersion: options.runtime?.appVersion ?? null,
          platform: options.runtime?.platform ?? null,
          arch: options.runtime?.arch ?? null,
          sqliteVersion: ledger.sqliteVersion,
          journalMode: ledger.journalMode,
          synchronous: ledger.synchronous,
          busyTimeoutMs: ledger.busyTimeoutMs,
          filesystem: ledger.filesystem,
        },
        options.observationFor?.(record.taskID) ?? null,
        closed,
        options.now?.() ?? Date.now(),
        options.policy ?? WATCH_CORRECTION_DEFAULT_POLICY,
      ),
    }
  }

  const view = (sessionID: string, taskID?: string): { outcome: WatchOutcome; ledger?: WatchLedger } => {
    const current = ensure()
    if (current.ledger === undefined) {
      return {
        outcome: failureOutcome(
          mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"),
        ),
      }
    }
    const shown =
      taskID === undefined
        ? current.ledger.ownTask(sessionID)
        : current.ledger.show({ sessionID, taskID })
    if (!shown.ok) {
      return { outcome: failureOutcome(mapLedgerFailure(shown.code, shown.detail)), ledger: current.ledger }
    }
    let task: WatchTaskView | null = null
    if (shown.value !== null) {
      if (isDelegatedChild(current.ledger, shown.value, sessionID)) {
        return {
          outcome: failureOutcome({
            code: "E_WATCH_UNSUPPORTED",
            reason:
              "A delegated child's details are available only through the delegation view after a fresh authority check.",
          }),
          ledger: current.ledger,
        }
      }
      const built = taskView(shown.value, current.ledger)
      if ("failure" in built) return { outcome: failureOutcome(built.failure), ledger: current.ledger }
      task = built.view
    }
    return {
      outcome: {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: task === null ? emptyWatchAlerts(true, null) : alertsFor(task.taskID),
        failure: null,
        created: false,
        duplicate: false,
        changed: false,
      },
      ledger: current.ledger,
    }
  }

  const notify = () => {
    try {
      options.onChanged?.()
    } catch {
      // A UI nudge is not part of the mutation; the ledger commit already holds.
    }
  }

  let delegationInstance: DelegationAuthority | undefined
  const delegationFor = (ledger: WatchLedger): DelegationAuthority | undefined => {
    if (options.delegation === undefined) return undefined
    if (typeof options.delegation !== "function") return options.delegation
    delegationInstance ??= options.delegation(ledger)
    return delegationInstance
  }

  const checkDelegated = async (taskID: string): Promise<DelegatedAuthorityVerdict> => {
    const current = ensure()
    if (current.ledger === undefined) {
      return {
        required: true,
        allowed: false,
        reason: `ledger ${current.failure?.code ?? "ledger_error"}`,
        check: null,
      }
    }
    const snapshot = current.ledger.delegatedAuthority(taskID)
    if (!snapshot.ok) {
      return { required: true, allowed: false, reason: `ledger ${snapshot.code}`, check: null }
    }
    if (snapshot.value.link === null) {
      return { required: false, allowed: true, reason: null, check: null }
    }
    if (closing) return { required: true, allowed: false, reason: "closing", check: null }
    const delegation = delegationFor(current.ledger)
    if (delegation === undefined) {
      return { required: true, allowed: false, reason: "delegation-guard-unavailable", check: null }
    }
    try {
      const check = await delegation.check(taskID)
      return {
        required: check.required,
        allowed: check.allowed,
        reason: check.allowed ? null : (check.missingEvidence ?? check.stopReason ?? "delegated authority is not valid"),
        check,
      }
    } catch {
      return { required: true, allowed: false, reason: "delegation-guard-failed", check: null }
    }
  }

  const recoveryPortFor = (): WatchRecoveryPort | undefined => {
    try {
      return options.recoveryPort?.()
    } catch {
      return undefined
    }
  }

  const recoveryReviewFor = (
    task: WatchTaskRecord,
    mode: WatchMode,
    intent: RecoveryIntent,
    deployment: "single-host-same-location" | undefined,
    resultingWatchState: "active" | "paused" | null,
    delegatedChild: boolean,
  ): RecoveryReviewView => ({
    terms: WATCH_RECOVERY_TERMS,
    branch: "ordinary",
    newOwnerActivation: options.activationID,
    newOwnerDescription: "this plugin instance at this location",
    intent,
    resultingWatchState,
    targetSessionID: task.targetSessionID,
    goal: delegatedChild ? null : task.goal,
    mode,
    deployment: deployment ?? null,
    expectedTaskVersion: task.version,
    expectedParentVersion: null,
    oldOwnerActivation: task.ownerActivation,
    oldGeneration: task.generation,
    parentTaskID: null,
    childTaskID: null,
    children: [],
    sourceGrants: [],
  })

  const recoveryHostFromEvidence = (
    evidence: RecoveryEvidence | null,
    scope: RecoveryScopeFacts | null,
    requireHost: boolean,
  ): RecoveryHostFacts => {
    const stable = evidence?.kind === "stable" ? evidence : null
    return {
      contractVersion: stable?.contractVersion ?? null,
      location: stable?.directory ?? (requireHost ? null : (scope?.directory ?? null)),
      peerScope: scope?.peerScope ?? null,
      bootID: stable?.boot ?? null,
      incarnation: stable?.incarnation ?? null,
      revision: stable?.revision ?? null,
      inboxFrontier: stable?.inboxCursor ?? null,
      inboxOrdinal: stable?.inboxOrdinal ?? null,
      inboxCoverage: stable?.coverage.inbox ?? null,
      trusted: stable !== null,
      gap: evidence !== null && stable === null,
      reason:
        evidence === null
          ? "fresh typed recovery evidence is unavailable"
          : evidence.kind === "stable"
            ? null
            : evidence.reason,
    }
  }

  interface RecoveryRead {
    readonly ledger: WatchLedger
    readonly task: WatchTaskRecord
    readonly facts: RecoveryFacts
    readonly scope: RecoveryScopeFacts | null
    readonly evidence: RecoveryEvidence | null
    readonly evidenceMissing: string | null
    readonly host: RecoveryHostFacts
    readonly gate: RecoveryGateResult
  }

  const readRecovery = async (input: {
    readonly callerSessionID: string
    readonly taskID: string
    readonly expectedVersion?: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<
    { readonly ok: true; readonly value: RecoveryRead } | { readonly ok: false; readonly failure: WatchFailure }
  > => {
    if (closing) return { ok: false, failure: closingFailure() }
    const current = ensure()
    if (current.ledger === undefined) {
      return {
        ok: false,
        failure: mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"),
      }
    }
    const ledger = current.ledger
    const shown = ledger.show({ taskID: input.taskID, sessionID: input.callerSessionID })
    if (!shown.ok) return { ok: false, failure: mapLedgerFailure(shown.code, shown.detail) }
    if (shown.value === null) {
      return { ok: false, failure: { code: "E_WATCH_NOT_FOUND", reason: "No recoverable task matches this session." } }
    }
    if (shown.value.initiatorSessionID !== input.callerSessionID) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_CALLER_MISMATCH",
          reason: "Only the task initiator can review or transfer this watch.",
        },
      }
    }
    const first = ledger.recoveryFacts(input.taskID)
    if (!first.ok) return { ok: false, failure: mapLedgerFailure(first.code, first.detail) }
    const firstTask = first.value.task
    const staleBinding = (): { readonly ok: false; readonly failure: WatchFailure } => ({
      ok: false,
      failure: {
        code: "E_WATCH_STALE",
        reason: "The task binding changed during the recovery review; no challenge was issued or consumed.",
        detail: "binding-changed",
      },
    })
    const readBound = ():
      | { readonly ok: true; readonly facts: RecoveryFacts }
      | { readonly ok: false; readonly failure: WatchFailure } => {
      const shown = ledger.show({ taskID: input.taskID, sessionID: input.callerSessionID })
      if (!shown.ok) return { ok: false, failure: mapLedgerFailure(shown.code, shown.detail) }
      if (shown.value === null) {
        return { ok: false, failure: { code: "E_WATCH_NOT_FOUND", reason: "No recoverable task matches this session." } }
      }
      const facts = ledger.recoveryFacts(input.taskID)
      if (!facts.ok) return { ok: false, failure: mapLedgerFailure(facts.code, facts.detail) }
      const task = facts.value.task
      if (
        task.taskID !== firstTask.taskID ||
        task.initiatorSessionID !== firstTask.initiatorSessionID ||
        task.targetSessionID !== firstTask.targetSessionID ||
        task.ownerActivation !== firstTask.ownerActivation ||
        task.generation !== firstTask.generation
      ) {
        return staleBinding()
      }
      return { ok: true, facts: facts.value }
    }

    const port = recoveryPortFor()
    const readScope = async (): Promise<RecoveryScopeFacts | null> => {
      if (port === undefined) return null
      try {
        return await port.scope(firstTask.targetSessionID)
      } catch {
        return null
      }
    }
    const scopeBefore = await readScope()
    if (closing) return { ok: false, failure: closingFailure() }
    const checkedBefore = readBound()
    if (!checkedBefore.ok) return checkedBefore

    let evidence: RecoveryEvidence | null = null
    if (
      (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
      port?.evidence !== undefined
    ) {
      try {
        evidence = await port.evidence({
          sessionID: firstTask.targetSessionID,
          taskID: firstTask.taskID,
        })
      } catch {
        evidence = null
      }
    }
    if (closing) return { ok: false, failure: closingFailure() }
    const checkedAfterObserve = readBound()
    if (!checkedAfterObserve.ok) return checkedAfterObserve

    const scopeFinal = await readScope()
    if (closing) return { ok: false, failure: closingFailure() }
    const checkedAfterScope = readBound()
    if (!checkedAfterScope.ok) return checkedAfterScope
    if (!sameRecoveryScope(scopeBefore, scopeFinal)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The current location or plugin scope changed during the recovery review; review it again.",
          detail: "scope-changed",
        },
      }
    }

    const task = checkedAfterScope.facts.task
    const scope = scopeFinal
    const requireHost = input.mode === "limited-correction" || input.intent === "resume-monitoring"
    const host = recoveryHostFromEvidence(evidence, scope, requireHost)
    const gate = recoveryGate({
      task,
      oldOwnerActivation: task.ownerActivation,
      oldGeneration: task.generation,
      expectedTaskVersion: input.expectedVersion ?? task.version,
      newOwnerActivation: options.activationID,
      targetSessionID: task.targetSessionID,
      mode: input.mode,
      intent: input.intent,
      ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      stop: checkedAfterScope.facts.stop,
      taskAttemptOpen: checkedAfterScope.facts.attemptOpen,
      sessionUnresolved: checkedAfterScope.facts.sessionUnresolved,
      host,
      directory: scope?.directory ?? null,
      peerScope: scope?.peerScope ?? null,
      closing,
      now: options.now?.() ?? Date.now(),
    })
    return {
      ok: true,
      value: {
        ledger,
        task,
        facts: checkedAfterScope.facts,
        scope,
        evidence,
        evidenceMissing: evidence?.kind === "missing" ? evidence.reason : null,
        host,
        gate,
      },
    }
  }

  const delegatedRecoveryRefusal = (facts: RecoveryFacts): string | null => {
    if (facts.delegatedChild) {
      return "a delegated child task must recover through the delegated same-task rebind branch"
    }
    if (facts.parentDelegationLink) {
      return "a task with an active delegation source or child link needs the delegated cascade branch"
    }
    return null
  }

  const recoveryFailure = (
    failure: WatchFailure,
    review: RecoveryReviewView | null = null,
    missingEvidence: string | null = null,
  ): WatchRecoveryOutcome => ({
    ok: false,
    challenge: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    review,
    missingEvidence,
    failure,
  })

  interface DelegatedRead {
    readonly ledger: WatchLedger
    readonly parent: WatchTaskRecord
    readonly child: WatchTaskRecord
    readonly link: DelegatedTaskLink
    readonly source: DelegationGrantRecord | null
    readonly childFacts: RecoveryFacts
    readonly parentFacts: RecoveryFacts
    readonly scope: RecoveryScopeFacts | null
    readonly parentScope: RecoveryScopeFacts | null
    readonly parentSession: { readonly parentID: string | null; readonly directory: string } | null
    readonly childSession: { readonly parentID: string | null; readonly directory: string } | null
    readonly evidence: RecoveryEvidence | null
    readonly host: RecoveryHostFacts
    readonly gate: RecoveryGateResult
    readonly missingEvidence: string | null
    readonly review: RecoveryReviewView
    readonly authorized: boolean
    /** The only blocking fact is the alert transfer-only wait-ownership gate. */
    readonly waitOwnershipOnly: boolean
  }

  const recoveryScopeRead = async (sessionID: string): Promise<RecoveryScopeFacts | null> => {
    const port = recoveryPortFor()
    if (port === undefined) return null
    try {
      return await port.scope(sessionID)
    } catch {
      return null
    }
  }
  const recoverySessionRead = async (
    sessionID: string,
  ): Promise<{ readonly parentID: string | null; readonly directory: string } | null> => {
    const port = recoveryPortFor()
    if (port?.sessionFacts === undefined) return null
    try {
      return await port.sessionFacts(sessionID)
    } catch {
      return null
    }
  }

  const readDelegatedRecovery = async (input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly childTaskID: string
    readonly expectedChildVersion?: number
    readonly expectedParentVersion?: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<
    { readonly ok: true; readonly value: DelegatedRead } | { readonly ok: false; readonly failure: WatchFailure }
  > => {
    if (closing) return { ok: false, failure: closingFailure() }
    const current = ensure()
    if (current.ledger === undefined) {
      return {
        ok: false,
        failure: mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"),
      }
    }
    const ledger = current.ledger
    const load = ():
      | {
          readonly ok: true
          readonly parent: WatchTaskRecord
          readonly child: WatchTaskRecord
          readonly link: DelegatedTaskLink
          readonly source: DelegationGrantRecord | null
          readonly childFacts: RecoveryFacts
          readonly parentFacts: RecoveryFacts
        }
      | { readonly ok: false; readonly failure: WatchFailure } => {
      const parentShown = ledger.show({ taskID: input.parentTaskID, sessionID: input.callerSessionID })
      if (!parentShown.ok) return { ok: false, failure: mapLedgerFailure(parentShown.code, parentShown.detail) }
      if (parentShown.value === null || parentShown.value.initiatorSessionID !== input.callerSessionID) {
        return { ok: false, failure: { code: "E_WATCH_NOT_FOUND", reason: "No delegated parent matches this session." } }
      }
      const childShown = ledger.show({ taskID: input.childTaskID, sessionID: input.callerSessionID })
      if (!childShown.ok) return { ok: false, failure: mapLedgerFailure(childShown.code, childShown.detail) }
      if (childShown.value === null || childShown.value.initiatorSessionID !== input.callerSessionID) {
        return { ok: false, failure: { code: "E_WATCH_NOT_FOUND", reason: "No delegated child matches this session." } }
      }
      const link = ledger.delegatedTaskLink(input.childTaskID)
      if (!link.ok) return { ok: false, failure: mapLedgerFailure(link.code, link.detail) }
      if (link.value === null || link.value.parentTaskID !== input.parentTaskID) {
        return {
          ok: false,
          failure: { code: "E_WATCH_INVALID_TRANSITION", reason: "This task is not a child of the named parent." },
        }
      }
      const grants = ledger.delegationGrantsFor(input.parentTaskID)
      if (!grants.ok) return { ok: false, failure: mapLedgerFailure(grants.code, grants.detail) }
      const source = grants.value.find(
        (grant) =>
          grant.state === "granted" &&
          grant.scopeTargetSessionID === childShown.value!.targetSessionID,
      ) ?? null
      const childFacts = ledger.recoveryFacts(input.childTaskID)
      if (!childFacts.ok) return { ok: false, failure: mapLedgerFailure(childFacts.code, childFacts.detail) }
      const parentFacts = ledger.recoveryFacts(input.parentTaskID)
      if (!parentFacts.ok) return { ok: false, failure: mapLedgerFailure(parentFacts.code, parentFacts.detail) }
      return {
        ok: true,
        parent: parentShown.value,
        child: childShown.value,
        link: link.value,
        source,
        childFacts: childFacts.value,
        parentFacts: parentFacts.value,
      }
    }
    const first = load()
    if (!first.ok) return first
    const port = recoveryPortFor()
    const readEvidence = async (): Promise<RecoveryEvidence | null> => {
      if (port?.evidence === undefined) return null
      try {
        return await port.evidence({ sessionID: first.child.targetSessionID, taskID: first.child.taskID })
      } catch {
        return null
      }
    }
    const [parentScopeA, childScopeA, parentSessionA, childSessionA, evidence] = await Promise.all([
      recoveryScopeRead(first.parent.targetSessionID),
      recoveryScopeRead(first.child.targetSessionID),
      recoverySessionRead(first.parent.targetSessionID),
      recoverySessionRead(first.child.targetSessionID),
      input.mode === "limited-correction" || input.intent === "resume-monitoring"
        ? readEvidence()
        : Promise.resolve(null),
    ])
    if (closing) return { ok: false, failure: closingFailure() }
    const second = load()
    if (!second.ok) return second
    if (!sameDelegatedBinding(first, second)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The parent/child/source binding changed during the review.",
          detail: "binding-changed",
        },
      }
    }
    const [parentScopeB, childScopeB, parentSessionB, childSessionB] = await Promise.all([
      recoveryScopeRead(second.parent.targetSessionID),
      recoveryScopeRead(second.child.targetSessionID),
      recoverySessionRead(second.parent.targetSessionID),
      recoverySessionRead(second.child.targetSessionID),
    ])
    if (closing) return { ok: false, failure: closingFailure() }
    const third = load()
    if (!third.ok) return third
    if (!sameDelegatedBinding(second, third)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The parent/child/source binding changed during the review.",
          detail: "binding-changed",
        },
      }
    }
    if (
      !sameRecoveryScope(parentScopeA, parentScopeB) ||
      !sameRecoveryScope(childScopeA, childScopeB) ||
      !sameSessionFact(parentSessionA, parentSessionB) ||
      !sameSessionFact(childSessionA, childSessionB)
    ) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The current location or one-hop parent fact changed during the review.",
          detail: "scope-changed",
        },
      }
    }
    const parent = third.parent
    const child = third.child
    const link = third.link
    const source = third.source
    const parentScope = parentScopeB
    const childScope = childScopeB
    const requireHost = input.mode === "limited-correction" || input.intent === "resume-monitoring"
    const host = recoveryHostFromEvidence(evidence, childScope, requireHost)
    const gate = recoveryGate({
      task: child,
      oldOwnerActivation: child.ownerActivation,
      oldGeneration: child.generation,
      expectedTaskVersion: input.expectedChildVersion ?? child.version,
      newOwnerActivation: options.activationID,
      targetSessionID: child.targetSessionID,
      mode: input.mode,
      intent: input.intent,
      ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      stop: third.childFacts.stop,
      taskAttemptOpen: third.childFacts.attemptOpen,
      sessionUnresolved: third.childFacts.sessionUnresolved,
      host,
      directory: childScope?.directory ?? null,
      peerScope: childScope?.peerScope ?? null,
      closing,
      now: options.now?.() ?? Date.now(),
    })
    const missing: string[] = []
    if (parent.ownerActivation !== options.activationID) {
      missing.push("the current parent owner is another activation")
    }
    if (parent.watchState !== "active" || parent.taskState === "completed") {
      missing.push("the parent task is not active and unfinished")
    }
    if (input.expectedParentVersion !== undefined && parent.version !== input.expectedParentVersion) {
      missing.push("the parent version changed")
    }
    if (input.expectedChildVersion !== undefined && child.version !== input.expectedChildVersion) {
      missing.push("the child version changed")
    }
    if (link.parentSessionID !== parent.targetSessionID || link.targetSessionID !== child.targetSessionID) {
      missing.push("the delegated link no longer matches this parent and child")
    }
    if (source === null || source.state !== "granted") {
      missing.push("no active source delegation grant covers this child")
    } else {
      if (source.ownerActivation !== parent.ownerActivation || source.generation !== parent.generation) {
        missing.push("the source grant belongs to another parent owner or generation")
      }
      if (source.scopeTargetSessionID !== child.targetSessionID) {
        missing.push("the source grant targets another child")
      }
      if (source.parentTaskVersion > parent.version) {
        missing.push("the source grant is newer than the parent task")
      }
      if (source.mode === "alert" && input.mode === "limited-correction") {
        missing.push("the requested mode is wider than the source grant")
      }
      if (input.mode === "limited-correction" && source.deployment !== "single-host-same-location") {
        missing.push("limited recovery needs the source deployment declaration")
      }
      if (
        source.scopeDirectory !== (childScope?.directory ?? null) ||
        source.scopePeerScope !== (childScope?.peerScope ?? null)
      ) {
        missing.push("the source grant location or scope differs from the current child session")
      }
    }
    const parentLink = ledger.delegatedTaskLink(parent.taskID)
    if (!parentLink.ok || parentLink.value !== null) {
      missing.push("the parent task is itself a delegated child; source inheritance is not recursive")
    }
    if (parentSessionA === null) {
      missing.push("the parent session's fresh facts are unavailable")
    } else if (parentScope !== null && parentSessionA.directory !== parentScope.directory) {
      missing.push("the parent session directory contradicts the current plugin scope")
    }
    if (childSessionA === null) {
      missing.push("the child session's fresh facts are unavailable")
    } else {
      if (childSessionA.parentID !== parent.targetSessionID) {
        missing.push("the child's fresh one-hop parent does not match the parent task")
      }
      if (childScope !== null && childSessionA.directory !== childScope.directory) {
        missing.push("the child session directory contradicts the current plugin scope")
      }
    }
    if (parentScope === null || childScope === null) {
      missing.push("the current location and plugin scope cannot be verified")
    } else if (
      parentScope.directory !== childScope.directory ||
      parentScope.peerScope !== childScope.peerScope ||
      parentScope.directory !== link.verifiedDirectory ||
      parentScope.peerScope !== link.verifiedScope
    ) {
      missing.push("the current location or plugin scope differs from the delegated link")
    }
    if (
      (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
      evidence?.kind === "missing"
    ) {
      missing.push(`fresh recovery evidence: ${evidence.reason}`)
    }
    const missingBeforeGate = missing.length
    if (!gate.allowed) missing.push(gate.missingEvidence ?? "the child recovery gate is closed")
    const waitOwnershipOnly =
      gate.stopReason === "wait-ownership-unverified" && missingBeforeGate === 0
    const authorized = missing.length === 0
    const baseReview = delegatedReviewFor(
      parent,
      child,
      source,
      input.mode,
      input.intent,
      input.deployment,
      options.activationID,
      authorized ? gate.resultingWatchState : null,
    )
    const review: RecoveryReviewView = { ...baseReview, goal: authorized ? child.goal : null }
    return {
      ok: true,
      value: {
        ledger,
        parent,
        child,
        link,
        source,
        childFacts: third.childFacts,
        parentFacts: third.parentFacts,
        scope: childScope,
        parentScope,
        parentSession: parentSessionB,
        childSession: childSessionB,
        evidence,
        host,
        gate,
        missingEvidence: missing[0] ?? null,
        review,
        authorized,
        waitOwnershipOnly,
      },
    }
  }

  interface CascadeChildRead {
    readonly child: DelegatedChildRecord
    readonly facts: RecoveryFacts
    readonly scope: RecoveryScopeFacts | null
    readonly session: { readonly parentID: string | null; readonly directory: string } | null
    readonly sourceGrantState: "granted" | "revoked"
  }
  interface CascadeRead {
    readonly ledger: WatchLedger
    readonly parent: WatchTaskRecord
    readonly parentFacts: RecoveryFacts
    readonly parentScope: RecoveryScopeFacts | null
    readonly parentSession: { readonly parentID: string | null; readonly directory: string } | null
    readonly children: readonly CascadeChildRead[]
    readonly grants: readonly DelegationGrantRecord[]
    readonly evidence: RecoveryEvidence | null
    readonly host: RecoveryHostFacts
    readonly gate: RecoveryGateResult
    readonly missingEvidence: string | null
    readonly review: RecoveryReviewView
    readonly authorized: boolean
    /** The only blocking fact is the alert transfer-only wait-ownership gate. */
    readonly waitOwnershipOnly: boolean
  }

  const readParentCascade = async (input: {
    readonly callerSessionID: string
    readonly parentTaskID: string
    readonly expectedParentVersion?: number
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<{ readonly ok: true; readonly value: CascadeRead } | { readonly ok: false; readonly failure: WatchFailure }> => {
    if (closing) return { ok: false, failure: closingFailure() }
    const current = ensure()
    if (current.ledger === undefined) {
      return {
        ok: false,
        failure: mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"),
      }
    }
    const ledger = current.ledger
    const load = ():
      | {
          readonly ok: true
          readonly parent: WatchTaskRecord
          readonly parentFacts: RecoveryFacts
          readonly children: readonly DelegatedChildRecord[]
          readonly grants: readonly DelegationGrantRecord[]
          readonly childFacts: ReadonlyMap<string, RecoveryFacts>
        }
      | { readonly ok: false; readonly failure: WatchFailure } => {
      const shown = ledger.show({ taskID: input.parentTaskID, sessionID: input.callerSessionID })
      if (!shown.ok) return { ok: false, failure: mapLedgerFailure(shown.code, shown.detail) }
      if (shown.value === null || shown.value.initiatorSessionID !== input.callerSessionID) {
        return { ok: false, failure: { code: "E_WATCH_NOT_FOUND", reason: "No cascading parent matches this session." } }
      }
      const children = ledger.listDelegatedChildren(input.parentTaskID)
      if (!children.ok) return { ok: false, failure: mapLedgerFailure(children.code, children.detail) }
      const grants = ledger.delegationGrantsFor(input.parentTaskID)
      if (!grants.ok) return { ok: false, failure: mapLedgerFailure(grants.code, grants.detail) }
      const parentFacts = ledger.recoveryFacts(input.parentTaskID)
      if (!parentFacts.ok) return { ok: false, failure: mapLedgerFailure(parentFacts.code, parentFacts.detail) }
      const childFacts = new Map<string, RecoveryFacts>()
      for (const child of children.value) {
        const facts = ledger.recoveryFacts(child.task.taskID)
        if (!facts.ok) return { ok: false, failure: mapLedgerFailure(facts.code, facts.detail) }
        childFacts.set(child.task.taskID, facts.value)
      }
      return { ok: true, parent: shown.value, parentFacts: parentFacts.value, children: children.value, grants: grants.value, childFacts }
    }
    const first = load()
    if (!first.ok) return first
    if (first.children.length > RECOVERY_CHILD_LIMIT || first.grants.filter((grant) => grant.state === "granted").length > RECOVERY_SOURCE_GRANT_LIMIT) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_UNSUPPORTED",
          reason: "The parent cascade review set exceeds the bounded child/source limit.",
        },
      }
    }
    const port = recoveryPortFor()
    const readEvidence = async (): Promise<RecoveryEvidence | null> => {
      if (port?.evidence === undefined) return null
      try {
        return await port.evidence({ sessionID: first.parent.targetSessionID, taskID: first.parent.taskID })
      } catch {
        return null
      }
    }
    const childSessions = [...first.children.map((child) => child.task.targetSessionID)]
    const [parentScopeA, parentSessionA, childFactsA, evidence] = await Promise.all([
      recoveryScopeRead(first.parent.targetSessionID),
      recoverySessionRead(first.parent.targetSessionID),
      Promise.all(
        childSessions.map(async (sessionID) => ({
          scope: await recoveryScopeRead(sessionID),
          session: await recoverySessionRead(sessionID),
        })),
      ),
      input.mode === "limited-correction" || input.intent === "resume-monitoring"
        ? readEvidence()
        : Promise.resolve(null),
    ])
    if (closing) return { ok: false, failure: closingFailure() }
    const second = load()
    if (!second.ok) return second
    if (!sameCascadeBinding(first, second)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The parent cascade child/source set changed during the review.",
          detail: "binding-changed",
        },
      }
    }
    const [parentScopeB, parentSessionB, childFactsB] = await Promise.all([
      recoveryScopeRead(second.parent.targetSessionID),
      recoverySessionRead(second.parent.targetSessionID),
      Promise.all(
        [...second.children].map(async (child) => ({
          scope: await recoveryScopeRead(child.task.targetSessionID),
          session: await recoverySessionRead(child.task.targetSessionID),
        })),
      ),
    ])
    if (closing) return { ok: false, failure: closingFailure() }
    const third = load()
    if (!third.ok) return third
    if (!sameCascadeBinding(second, third)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The parent cascade child/source set changed during the review.",
          detail: "binding-changed",
        },
      }
    }
    if (!sameRecoveryScope(parentScopeA, parentScopeB) || !sameSessionFact(parentSessionA, parentSessionB)) {
      return {
        ok: false,
        failure: {
          code: "E_WATCH_STALE",
          reason: "The parent location/scope changed during the review.",
          detail: "scope-changed",
        },
      }
    }
    if (childFactsA.length !== childFactsB.length) {
      return {
        ok: false,
        failure: { code: "E_WATCH_STALE", reason: "The child set changed during the review.", detail: "binding-changed" },
      }
    }
    for (let index = 0; index < childFactsA.length; index += 1) {
      const before = childFactsA[index]
      const after = childFactsB[index]
      if (
        before === undefined ||
        after === undefined ||
        !sameRecoveryScope(before.scope, after.scope) ||
        !sameSessionFact(before.session, after.session)
      ) {
        return {
          ok: false,
          failure: {
            code: "E_WATCH_STALE",
            reason: "A child location/scope or one-hop fact changed during the review.",
            detail: "scope-changed",
          },
        }
      }
    }
    const parent = third.parent
    const grants = third.grants
    const activeGrants = grants.filter((grant) => grant.state === "granted")
    const sourceViews: RecoverySourceGrantView[] = activeGrants.map(recoverySourceGrantView)
    const parentScope = parentScopeB
    const childReads: CascadeChildRead[] = third.children.map((child, index) => {
      const linkGrant = grants.find((grant) => grant.grantID === child.link.grantID)
      return {
        child,
        facts: third.childFacts.get(child.task.taskID)!,
        scope: childFactsB[index]?.scope ?? null,
        session: childFactsB[index]?.session ?? null,
        sourceGrantState: linkGrant?.state === "granted" ? "granted" : "revoked",
      }
    })
    const requireHost = input.mode === "limited-correction" || input.intent === "resume-monitoring"
    const host = recoveryHostFromEvidence(evidence, parentScope, requireHost)
    const gate = recoveryGate({
      task: parent,
      oldOwnerActivation: parent.ownerActivation,
      oldGeneration: parent.generation,
      expectedTaskVersion: input.expectedParentVersion ?? parent.version,
      newOwnerActivation: options.activationID,
      targetSessionID: parent.targetSessionID,
      mode: input.mode,
      intent: input.intent,
      ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      stop: third.parentFacts.stop,
      taskAttemptOpen: third.parentFacts.attemptOpen,
      sessionUnresolved: third.parentFacts.sessionUnresolved,
      host,
      directory: parentScope?.directory ?? null,
      peerScope: parentScope?.peerScope ?? null,
      closing,
      now: options.now?.() ?? Date.now(),
    })
    const missing: string[] = []
    if (input.expectedParentVersion !== undefined && parent.version !== input.expectedParentVersion) {
      missing.push("the parent version changed")
    }
    if (third.children.length === 0 && activeGrants.length === 0) {
      missing.push("the parent has no delegated children or active source grants; use ordinary recovery")
    }
    if (parentScope === null) {
      missing.push("the current parent location and plugin scope cannot be verified")
    }
    const parentLink = ledger.delegatedTaskLink(parent.taskID)
    if (!parentLink.ok || parentLink.value !== null) {
      missing.push("the parent task is itself a delegated child; source inheritance is not recursive")
    }
    if (parentSessionB === null) {
      missing.push("the parent session's fresh facts are unavailable")
    } else if (parentScope !== null && parentSessionB.directory !== parentScope.directory) {
      missing.push("the parent session directory contradicts the current plugin scope")
    }
    for (const child of childReads) {
      if (child.facts.stop.state !== "quiesced" || child.facts.stop.closedAt === null) {
        missing.push(`the child ${child.child.task.taskID} has no closed quiescence proof`)
      }
      if (child.facts.attemptOpen) {
        missing.push(`the child ${child.child.task.taskID} has an unresolved attempt`)
      }
      if (child.facts.sessionUnresolved) {
        missing.push(`another task for child ${child.child.task.taskID} is unresolved`)
      }
      if (
        child.scope === null ||
        child.scope.directory !== parentScope?.directory ||
        child.scope.peerScope !== parentScope?.peerScope ||
        child.child.link.verifiedDirectory !== parentScope?.directory ||
        child.child.link.verifiedScope !== parentScope?.peerScope
      ) {
        missing.push(`the child ${child.child.task.taskID} is at another location or scope`)
      }
      if (child.session === null) {
        missing.push(`the child ${child.child.task.taskID} has no fresh session facts`)
      } else {
        if (child.session.parentID !== parent.targetSessionID) {
          missing.push(`the child ${child.child.task.taskID} has no fresh one-hop parent match`)
        }
        if (child.scope !== null && child.session.directory !== child.scope.directory) {
          missing.push(`the child ${child.child.task.taskID} session directory contradicts its plugin scope`)
        }
      }
    }
    for (const grant of activeGrants) {
      if (grant.ownerActivation !== parent.ownerActivation || grant.generation !== parent.generation) {
        missing.push("an active source grant belongs to another parent owner or generation")
      }
      if (grant.scopeDirectory !== parentScope?.directory || grant.scopePeerScope !== parentScope?.peerScope) {
        missing.push("an active source grant is at another location or scope")
      }
    }
    if (
      (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
      evidence?.kind === "missing"
    ) {
      missing.push(`fresh recovery evidence: ${evidence.reason}`)
    }
    const missingBeforeGate = missing.length
    if (!gate.allowed) missing.push(gate.missingEvidence ?? "the parent recovery gate is closed")
    const waitOwnershipOnly =
      gate.stopReason === "wait-ownership-unverified" && missingBeforeGate === 0
    const authorized = missing.length === 0
    // A child that left the parent's current scope, lost its one-hop link or
    // has no fresh session facts is named in the missing evidence, but its
    // current task/grant state is not included in the review view.
    const visibleChild = (child: CascadeChildRead): boolean => {
      if (parentScope === null) return false
      if (
        child.scope === null ||
        child.scope.directory !== parentScope.directory ||
        child.scope.peerScope !== parentScope.peerScope ||
        child.child.link.parentTaskID !== parent.taskID ||
        child.child.link.verifiedDirectory !== parentScope.directory ||
        child.child.link.verifiedScope !== parentScope.peerScope
      ) {
        return false
      }
      if (child.session === null) return false
      if (child.session.parentID !== parent.targetSessionID) return false
      if (child.session.directory !== child.scope.directory) return false
      return true
    }
    const review = cascadeReviewFor(
      parent,
      input.mode,
      input.intent,
      input.deployment,
      options.activationID,
      childReads
        .filter(visibleChild)
        .map((child) => recoveryChildView(child.child, child.facts, child.sourceGrantState)),
      sourceViews,
    )
    return {
      ok: true,
      value: {
        ledger,
        parent,
        parentFacts: third.parentFacts,
        parentScope,
        parentSession: parentSessionB,
        children: childReads,
        grants,
        evidence,
        host,
        gate,
        missingEvidence: missing[0] ?? null,
        review,
        authorized,
        waitOwnershipOnly,
      },
    }
  }

  const sameDelegatedBinding = (
    left: {
      readonly parent: WatchTaskRecord
      readonly child: WatchTaskRecord
      readonly link: DelegatedTaskLink
      readonly source: DelegationGrantRecord | null
    },
    right: {
      readonly parent: WatchTaskRecord
      readonly child: WatchTaskRecord
      readonly link: DelegatedTaskLink
      readonly source: DelegationGrantRecord | null
    },
  ): boolean =>
    sameTaskBinding(left.parent, right.parent) &&
    sameTaskBinding(left.child, right.child) &&
    left.link.grantID === right.link.grantID &&
    left.link.grantVersion === right.link.grantVersion &&
    left.link.parentTaskID === right.link.parentTaskID &&
    left.link.targetSessionID === right.link.targetSessionID &&
    (left.source === null || right.source === null
      ? left.source === right.source
      : left.source.grantID === right.source.grantID &&
        left.source.version === right.source.version &&
        left.source.state === right.source.state)

  const application: Omit<WatchApplication, "settled" | "whenSettled"> = {
    status() {
      const current = ensure()
      if (current.ledger === undefined) {
        return {
          available: false,
          reason: `${current.failure?.code ?? "ledger_error"}: ${current.failure?.detail ?? "unknown"}`,
          sqliteVersion: null,
          journalMode: null,
          synchronous: null,
          busyTimeoutMs: null,
          filesystem: null,
          appVersion: options.runtime?.appVersion ?? null,
          platform: options.runtime?.platform ?? null,
          arch: options.runtime?.arch ?? null,
        }
      }
      return {
        available: true,
        reason: null,
        sqliteVersion: current.ledger.sqliteVersion,
        journalMode: current.ledger.journalMode,
        synchronous: current.ledger.synchronous,
        busyTimeoutMs: current.ledger.busyTimeoutMs,
        filesystem: current.ledger.filesystem,
        appVersion: options.runtime?.appVersion ?? null,
        platform: options.runtime?.platform ?? null,
        arch: options.runtime?.arch ?? null,
      }
    },

    show(input) {
      const sessionID = readIdentifier(input.sessionID, "sessionID")
      if (!sessionID.ok) return failureOutcome(invalid(sessionID.reason))
      const taskID = input.taskID === undefined ? undefined : readIdentifier(input.taskID, "taskID")
      if (taskID !== undefined && !taskID.ok) return failureOutcome(invalid(taskID.reason))
      return view(sessionID.value, taskID?.value).outcome
    },

    enroll(input) {
      if (closing) return failureOutcome(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return failureOutcome(invalid(caller.reason))
      if (input.mode !== undefined && input.mode !== "alert") {
        return failureOutcome(unsupported(CORRECTION_UNAVAILABLE_REASON))
      }
      let targetID = caller.value
      if (input.targetSessionID !== undefined) {
        const target = readIdentifier(input.targetSessionID, "targetSessionID")
        if (!target.ok) return failureOutcome(invalid(target.reason))
        targetID = target.value
      }
      if (targetID !== caller.value) {
        return failureOutcome(unsupported(DELEGATION_UNAVAILABLE_REASON))
      }
      const requestID = readIdentifier(input.requestID, "requestID")
      if (!requestID.ok) return failureOutcome(invalid(requestID.reason))
      const goal = readGoal(input.goal)
      if (!goal.ok) return failureOutcome(invalid(goal.reason))

      const current = ensure()
      if (current.ledger === undefined) {
        return failureOutcome(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const enrolled = current.ledger.enroll({
        requestId: requestID.value,
        initiatorSessionId: caller.value,
        targetSessionId: targetID,
        goal: goal.value,
        mode: "alert",
        ownerActivation: options.activationID,
      })
      if (!enrolled.ok) return failureOutcome(mapLedgerFailure(enrolled.code, enrolled.detail))
      if (enrolled.value.created) notify()
      const built = taskView(enrolled.value.task, current.ledger)
      if ("failure" in built) return failureOutcome(built.failure)
      const task = built.view
      return {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: alertsFor(task.taskID),
        failure: null,
        created: enrolled.value.created,
        duplicate: false,
        changed: enrolled.value.created,
      }
    },

    report(input) {
      if (closing) return failureOutcome(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return failureOutcome(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return failureOutcome(invalid(taskID.reason))
      const reportID = readIdentifier(input.reportID, "reportID")
      if (!reportID.ok) return failureOutcome(invalid(reportID.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return failureOutcome(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const reported = current.ledger.report({
        taskId: taskID.value,
        callerSessionId: caller.value,
        expectedVersion: input.expectedVersion,
        reportId: reportID.value,
        kind: input.kind,
        evidence: input.evidence,
      })
      if (!reported.ok) return failureOutcome(mapLedgerFailure(reported.code, reported.detail))
      if (!reported.value.duplicate) {
        notify()
        if (input.kind === "progress" && input.evidence.reference !== undefined) {
          tryRecovery(current.ledger, reported.value.task, caller.value, input.reportID, input.evidence.reference, options.now?.() ?? Date.now(), notify)
        }
      }
      const built = taskView(reported.value.task, current.ledger)
      if ("failure" in built) return failureOutcome(built.failure)
      const task = built.view
      return {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: alertsFor(task.taskID),
        failure: null,
        created: false,
        duplicate: reported.value.duplicate,
        changed: !reported.value.duplicate,
      }
    },

    async delegate(input) {
      if (closing) return failureOutcome(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return failureOutcome(invalid(caller.reason))
      const parentTaskID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentTaskID.ok) return failureOutcome(invalid(parentTaskID.reason))
      const target = readIdentifier(input.targetSessionID, "targetSessionID")
      if (!target.ok) return failureOutcome(invalid(target.reason))
      const requestID = readIdentifier(input.requestID, "requestID")
      if (!requestID.ok) return failureOutcome(invalid(requestID.reason))
      const goal = readGoal(input.goal)
      if (!goal.ok) return failureOutcome(invalid(goal.reason))
      const mode = readDelegationMode(input.mode ?? "alert")
      if (!mode.ok) return failureOutcome(invalid(mode.reason))
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
        return failureOutcome(invalid("expectedVersion must be a positive integer"))
      }
      const current = ensure()
      if (current.ledger === undefined) {
        return failureOutcome(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const delegation = delegationFor(current.ledger)
      if (delegation === undefined) {
        return failureOutcome(unsupported("The delegated-authority guard is not wired at this location; no child was enrolled."))
      }
      const parentShown = current.ledger.show({ sessionID: caller.value, taskID: parentTaskID.value })
      if (!parentShown.ok) return failureOutcome(mapLedgerFailure(parentShown.code, parentShown.detail))
      if (parentShown.value === null) {
        return failureOutcome({ code: "E_WATCH_NOT_FOUND", reason: "No parent task matches that id for this session." })
      }
      const parentTask = parentShown.value
      const grantResult = current.ledger.delegationGrantFor({
        parentTaskID: parentTask.taskID,
        targetSessionID: target.value,
      })
      if (!grantResult.ok) return failureOutcome(mapLedgerFailure(grantResult.code, grantResult.detail))
      const children = current.ledger.listDelegatedChildren(parentTask.taskID)
      if (!children.ok) return failureOutcome(mapLedgerFailure(children.code, children.detail))
      // A completed/ended child is history: an explicit new delegation may
      // create a new task, and a repeated request is resolved by the ledger's
      // idempotency below. Only a live task can occupy the child's one slot.
      const existingLink = children.value.find(
        (entry) =>
          entry.task.targetSessionID === target.value &&
          (entry.task.watchState === "active" || entry.task.watchState === "paused"),
      )
      const existingChild =
        existingLink === undefined
          ? null
          : {
              task: existingLink.task,
              delegatedByThisGrant:
                grantResult.value !== null && existingLink.link.grantID === grantResult.value.grantID,
            }

      const [parentFacts, childFacts] = await Promise.all([
        delegation.facts(parentTask.targetSessionID),
        delegation.facts(target.value),
      ])
      if (closing) return failureOutcome(closingFailure())
      const gate = delegationEnrollmentGate(
        {
          parentTask,
          parent: parentFacts.session,
          child: childFacts.session,
          parentScope: parentFacts.scope?.scope ?? null,
          childScope: childFacts.scope?.scope ?? null,
          grant: grantResult.value,
          existingChild,
          ownerActivation: options.activationID,
          closing,
        },
        {
          parentTaskID: parentTask.taskID,
          targetSessionID: target.value,
          mode: mode.value,
          requestID: requestID.value,
          goal: goal.value,
        },
      )
      if (!gate.allowed) {
        return failureOutcome(delegationFailure(gate.stopReason, gate.missingEvidence))
      }
      if (parentFacts.session === null || childFacts.session === null || childFacts.scope === null) {
        return failureOutcome(delegationFailure("authority-unknown", "fresh host facts disappeared before enrollment"))
      }
      if (grantResult.value === null) {
        return failureOutcome(delegationFailure("grant-missing", "the delegation grant disappeared before enrollment"))
      }
      const enrolled = current.ledger.delegatedEnroll({
        requestId: requestID.value,
        initiatorSessionId: caller.value,
        targetSessionId: target.value,
        parentTaskId: parentTask.taskID,
        goal: goal.value,
        mode: mode.value,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        grantId: grantResult.value.grantID,
        grantVersion: grantResult.value.version,
        verifiedParentId: parentFacts.session.id,
        verifiedDirectory: childFacts.session.directory,
        verifiedScope: childFacts.scope.scope,
        verifiedScopeSource: childFacts.scope.source,
      })
      if (!enrolled.ok) return failureOutcome(mapLedgerFailure(enrolled.code, enrolled.detail))
      if (enrolled.value.created) notify()
      const built = taskView(enrolled.value.task, current.ledger)
      if ("failure" in built) return failureOutcome(built.failure)
      const task = built.view
      return {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: alertsFor(task.taskID),
        failure: null,
        created: enrolled.value.created,
        duplicate: !enrolled.value.created,
        changed: enrolled.value.created,
      }
    },

    async prepareDelegationGrant(input) {
      if (closing) return delegationGrantFailure(closingFailure())
      const validation = readDelegationGrantRequest(input)
      if (!validation.ok) return delegationGrantFailure(invalid(validation.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return delegationGrantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const delegation = delegationFor(current.ledger)
      if (delegation === undefined) {
        return delegationGrantFailure(unsupported("The delegated-authority guard is not wired at this location; no challenge was prepared."))
      }
      const parent = current.ledger.show({ sessionID: validation.value.callerSessionID, taskID: validation.value.parentTaskID })
      if (!parent.ok) return delegationGrantFailure(mapLedgerFailure(parent.code, parent.detail))
      if (parent.value === null) {
        return delegationGrantFailure({ code: "E_WATCH_NOT_FOUND", reason: "No parent task matches that id for this session." })
      }
      const existing = current.ledger.delegationGrantFor({
        parentTaskID: validation.value.parentTaskID,
        targetSessionID: validation.value.targetSessionID,
      })
      if (!existing.ok) return delegationGrantFailure(mapLedgerFailure(existing.code, existing.detail))
      const [parentFacts, childFacts] = await Promise.all([
        delegation.facts(parent.value.targetSessionID),
        delegation.facts(validation.value.targetSessionID),
      ])
      if (closing) return delegationGrantFailure(closingFailure())
      const gate = delegationGrantGate({
        parentTask: parent.value,
        callerSessionID: validation.value.callerSessionID,
        ownerActivation: options.activationID,
        expectedVersion: validation.value.expectedVersion,
        targetSessionID: validation.value.targetSessionID,
        mode: validation.value.mode,
        parent: parentFacts.session,
        child: childFacts.session,
        parentScope: parentFacts.scope?.scope ?? null,
        childScope: childFacts.scope?.scope ?? null,
        existingGrant: existing.value,
        closing,
      })
      if (!gate.allowed) {
        return delegationGrantFailure(delegationFailure(gate.stopReason, gate.missingEvidence))
      }
      if (childFacts.session === null || childFacts.scope === null) {
        return delegationGrantFailure(delegationFailure("authority-unknown", "fresh host facts disappeared before the review"))
      }
      const prepared = current.ledger.prepareDelegationGrant({
        taskId: parent.value.taskID,
        callerSessionId: validation.value.callerSessionID,
        ownerActivation: options.activationID,
        expectedVersion: validation.value.expectedVersion,
        targetSessionId: validation.value.targetSessionID,
        mode: validation.value.mode,
        scopeDirectory: childFacts.session.directory,
        scopePeerScope: childFacts.scope.scope,
        ...(validation.value.deployment === undefined ? {} : { deployment: validation.value.deployment }),
        at: options.now?.() ?? Date.now(),
      })
      if (!prepared.ok) return delegationGrantFailure(mapLedgerFailure(prepared.code, prepared.detail))
      const built = taskView(parent.value, current.ledger)
      if ("failure" in built) return delegationGrantFailure(built.failure)
      return {
        ...delegationGrantSuccess(built.view),
        challenge: prepared.value,
        review: {
          delegationTerms: WATCH_DELEGATION_TERMS,
          correctionTerms: WATCH_CORRECTION_TERMS,
          deploymentRequired: validation.value.mode === "limited-correction",
          derivesCorrectionGrant: validation.value.mode === "limited-correction",
        },
      }
    },

    async confirmDelegationGrant(input) {
      if (closing) return delegationGrantFailure(closingFailure())
      const challenge = readIdentifier(input.challenge, "challenge")
      if (!challenge.ok) return delegationGrantFailure(invalid(challenge.reason))
      const parentTaskID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentTaskID.ok) return delegationGrantFailure(invalid(parentTaskID.reason))
      const target = readIdentifier(input.targetSessionID, "targetSessionID")
      if (!target.ok) return delegationGrantFailure(invalid(target.reason))
      const scopeDirectory = readDelegationScopeText(input.scopeDirectory, "scopeDirectory")
      if (!scopeDirectory.ok) return delegationGrantFailure(invalid(scopeDirectory.reason))
      const scopePeerScope = readDelegationScopeText(input.scopePeerScope, "scopePeerScope")
      if (!scopePeerScope.ok) return delegationGrantFailure(invalid(scopePeerScope.reason))
      const termsDigest = readIdentifier(input.termsDigest, "termsDigest")
      if (!termsDigest.ok) return delegationGrantFailure(invalid(termsDigest.reason))
      const mode = readDelegationMode(input.mode)
      if (!mode.ok) return delegationGrantFailure(invalid(mode.reason))
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
        return delegationGrantFailure(invalid("expectedVersion must be a positive integer"))
      }
      if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
        return delegationGrantFailure(invalid("generation must be a positive integer"))
      }
      const current = ensure()
      if (current.ledger === undefined) {
        return delegationGrantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const delegation = delegationFor(current.ledger)
      if (delegation === undefined) {
        return delegationGrantFailure(unsupported("The delegated-authority guard is not wired at this location; no grant was confirmed."))
      }
      const parent = current.ledger.show({ sessionID: input.callerSessionID, taskID: parentTaskID.value })
      if (!parent.ok) return delegationGrantFailure(mapLedgerFailure(parent.code, parent.detail))
      if (parent.value === null) {
        return delegationGrantFailure({ code: "E_WATCH_NOT_FOUND", reason: "No parent task matches that id for this session." })
      }
      const existing = current.ledger.delegationGrantFor({
        parentTaskID: parentTaskID.value,
        targetSessionID: target.value,
      })
      if (!existing.ok) return delegationGrantFailure(mapLedgerFailure(existing.code, existing.detail))
      const [parentFacts, childFacts] = await Promise.all([
        delegation.facts(parent.value.targetSessionID),
        delegation.facts(target.value),
      ])
      if (closing) return delegationGrantFailure(closingFailure())
      const gate = delegationGrantGate({
        parentTask: parent.value,
        callerSessionID: input.callerSessionID,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        targetSessionID: target.value,
        mode: mode.value,
        parent: parentFacts.session,
        child: childFacts.session,
        parentScope: parentFacts.scope?.scope ?? null,
        childScope: childFacts.scope?.scope ?? null,
        existingGrant: existing.value,
        closing,
      })
      if (!gate.allowed) return delegationGrantFailure(delegationFailure(gate.stopReason, gate.missingEvidence))
      if (
        parentFacts.session === null ||
        childFacts.session === null ||
        parentFacts.scope === null ||
        childFacts.scope === null
      ) {
        return delegationGrantFailure(delegationFailure("authority-unknown", "fresh host facts disappeared before confirmation"))
      }
      if (
        parentFacts.session.directory !== scopeDirectory.value ||
        childFacts.session.directory !== scopeDirectory.value
      ) {
        return delegationGrantFailure(
          delegationFailure("location-mismatch", "the current host location differs from the reviewed challenge"),
        )
      }
      if (parentFacts.scope.scope !== scopePeerScope.value || childFacts.scope.scope !== scopePeerScope.value) {
        return delegationGrantFailure(
          delegationFailure("scope-mismatch", "the current scope differs from the reviewed challenge"),
        )
      }
      // Host facts were awaited above; re-read the durable facts and closing
      // before consuming the challenge. A changed task version means the
      // reviewed challenge no longer describes the same parent state.
      if (closing) return delegationGrantFailure(closingFailure())
      const after = current.ledger.show({ sessionID: input.callerSessionID, taskID: parentTaskID.value })
      if (!after.ok) return delegationGrantFailure(mapLedgerFailure(after.code, after.detail))
      if (
        after.value === null ||
        after.value.version !== input.expectedVersion ||
        after.value.generation !== input.generation
      ) {
        return delegationGrantFailure(
          delegationFailure("grant-stale", "the parent task changed during the confirmation"),
        )
      }
      const afterGrant = current.ledger.delegationGrantFor({
        parentTaskID: parentTaskID.value,
        targetSessionID: target.value,
      })
      if (!afterGrant.ok) return delegationGrantFailure(mapLedgerFailure(afterGrant.code, afterGrant.detail))
      if (afterGrant.value?.state === "granted") {
        return delegationGrantFailure(delegationFailure("grant-active", "another delegation grant won the race"))
      }
      const confirmed = current.ledger.confirmDelegationGrant({
        challenge: challenge.value,
        taskId: parentTaskID.value,
        callerSessionId: input.callerSessionID,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        generation: input.generation,
        targetSessionId: target.value,
        mode: mode.value,
        scopeDirectory: scopeDirectory.value,
        scopePeerScope: scopePeerScope.value,
        termsDigest: termsDigest.value,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        at: options.now?.() ?? Date.now(),
      })
      if (!confirmed.ok) return delegationGrantFailure(mapLedgerFailure(confirmed.code, confirmed.detail))
      notify()
      const built = taskView(confirmed.value.task, current.ledger)
      if ("failure" in built) return delegationGrantFailure(built.failure)
      return {
        ...delegationGrantSuccess(built.view),
        challenge: null,
        grant: delegationGrantView(confirmed.value.grant),
        review: {
          delegationTerms: WATCH_DELEGATION_TERMS,
          correctionTerms: WATCH_CORRECTION_TERMS,
          deploymentRequired: mode.value === "limited-correction",
          derivesCorrectionGrant: mode.value === "limited-correction",
        },
      }
    },

    async revokeDelegationGrant(input) {
      if (closing) return delegationGrantFailure(closingFailure())
      const parentTaskID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentTaskID.ok) return delegationGrantFailure(invalid(parentTaskID.reason))
      const target = readIdentifier(input.targetSessionID, "targetSessionID")
      if (!target.ok) return delegationGrantFailure(invalid(target.reason))
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
        return delegationGrantFailure(invalid("expectedVersion must be a positive integer"))
      }
      const current = ensure()
      if (current.ledger === undefined) {
        return delegationGrantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const revoked = current.ledger.revokeDelegationGrant({
        parentTaskId: parentTaskID.value,
        targetSessionId: target.value,
        callerSessionId: input.callerSessionID,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        at: options.now?.() ?? Date.now(),
      })
      if (!revoked.ok) return delegationGrantFailure(mapLedgerFailure(revoked.code, revoked.detail))
      if (revoked.value.changed) notify()
      const shown = current.ledger.show({ sessionID: input.callerSessionID, taskID: parentTaskID.value })
      if (!shown.ok) return delegationGrantFailure(mapLedgerFailure(shown.code, shown.detail))
      const built = shown.value === null ? undefined : taskView(shown.value, current.ledger)
      if (built !== undefined && "failure" in built) return delegationGrantFailure(built.failure)
      return {
        ...delegationGrantSuccess(built?.view ?? null),
        challenge: null,
        grant: delegationGrantView(revoked.value.grant),
        review: {
          delegationTerms: WATCH_DELEGATION_TERMS,
          correctionTerms: WATCH_CORRECTION_TERMS,
          deploymentRequired: revoked.value.grant.mode === "limited-correction",
          derivesCorrectionGrant: revoked.value.grant.mode === "limited-correction",
        },
      }
    },

    async delegationView(input) {
      const sessionID = readIdentifier(input.sessionID, "sessionID")
      if (!sessionID.ok) return delegationViewFailure("E_WATCH_INVALID", sessionID.reason, "")
      const parentTaskID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentTaskID.ok) return delegationViewFailure("E_WATCH_INVALID", parentTaskID.reason, "")
      const current = ensure()
      if (current.ledger === undefined) {
        return delegationViewFailure(
          "E_WATCH_UNAVAILABLE",
          current.failure?.detail ?? "the watch ledger is unavailable",
          parentTaskID.value,
        )
      }
      const parent = current.ledger.show({ sessionID: sessionID.value, taskID: parentTaskID.value })
      if (!parent.ok) return delegationViewFailure("E_WATCH_UNAVAILABLE", parent.detail, parentTaskID.value)
      if (parent.value === null) return delegationViewFailure("E_WATCH_NOT_FOUND", "no such parent task", parentTaskID.value)
      const parentTask = parent.value
      if (
        parentTask.initiatorSessionID !== sessionID.value ||
        parentTask.targetSessionID !== sessionID.value
      ) {
        return delegationViewFailure(
          "E_WATCH_UNSUPPORTED",
          "only the parent's own self-enrolled task has a delegation view",
          parentTaskID.value,
        )
      }
      const grants = current.ledger.delegationGrantsFor(parentTask.taskID)
      if (!grants.ok) return delegationViewFailure("E_WATCH_UNAVAILABLE", grants.detail, parentTask.taskID)
      const children = current.ledger.listDelegatedChildren(parentTask.taskID)
      if (!children.ok) return delegationViewFailure("E_WATCH_UNAVAILABLE", children.detail, parentTask.taskID)
      const views = []
      for (const child of children.value) {
        const verdict = await checkDelegated(child.task.taskID)
        if (closing) return delegationViewFailure("E_WATCH_UNAVAILABLE", "the watch application is closing", parentTask.taskID)
        const grant = grants.value.find((entry) => entry.grantID === child.link.grantID) ?? null
        const checked =
          verdict.check ??
          deniedAuthorityCheck({
            taskID: child.task.taskID,
            targetSessionID: child.task.targetSessionID,
            taskVersion: child.task.version,
            generation: child.task.generation,
            parentTaskID: child.link.parentTaskID,
            grantID: child.link.grantID,
            grantVersion: child.link.grantVersion,
            reason: verdict.reason ?? "delegated authority is unavailable",
            checkedAt: options.now?.() ?? Date.now(),
          })
        let taskViewValue: WatchTaskView | null = null
        let alerts: WatchAlertsView | null = null
        if (checked.required && checked.allowed) {
          const built = taskView(child.task, current.ledger)
          if (!("failure" in built)) {
            taskViewValue = built.view
            alerts = alertsFor(child.task.taskID)
          }
        }
        views.push(
          delegatedChildView({
            taskID: child.task.taskID,
            parentTaskID: child.link.parentTaskID,
            parentSessionID: child.link.parentSessionID,
            targetSessionID: child.task.targetSessionID,
            grant,
            checked,
            task: taskViewValue,
            alerts,
          }),
        )
      }
      return {
        ok: true,
        parentTaskID: parentTask.taskID,
        parentSessionID: parentTask.targetSessionID,
        grants: grants.value.map(delegationGrantView),
        children: views,
        failure: null,
      }
    },

    checkDelegatedAuthority(taskID) {
      const id = readIdentifier(taskID, "taskID")
      if (!id.ok) {
        return Promise.resolve({ required: true, allowed: false, reason: id.reason, check: null })
      }
      return checkDelegated(id.value)
    },

    async receipt(input) {
      if (closing) return receiptFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return receiptFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return receiptFailure(invalid(taskID.reason))
      const attemptID = readIdentifier(input.attemptID, "attemptID")
      if (!attemptID.ok) return receiptFailure(invalid(attemptID.reason))
      const correlation = readIdentifier(input.correlation, "correlation")
      if (!correlation.ok) return receiptFailure(invalid(correlation.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return receiptFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      let authorityRefusalReason: string | undefined
      const link = current.ledger.delegatedTaskLink(taskID.value)
      if (!link.ok) return receiptFailure(mapLedgerFailure(link.code, link.detail))
      if (link.value !== null) {
        const verdict = await checkDelegated(taskID.value)
        if (closing) return receiptFailure(closingFailure())
        if (!verdict.allowed) {
          authorityRefusalReason = `delegation-${verdict.reason ?? "authority-unknown"}`
        }
      }
      const received = current.ledger.recordCorrectionReceipt({
        taskId: taskID.value,
        reservationId: attemptID.value,
        callerSessionId: caller.value,
        currentActivationId: options.activationID,
        correlation: correlation.value,
        ...(authorityRefusalReason === undefined ? {} : { authorityRefusalReason }),
        at: options.now?.() ?? Date.now(),
      })
      if (!received.ok) return receiptFailure(mapLedgerFailure(received.code, received.detail))
      if (!received.value.duplicate) notify()
      const shown = current.ledger.show({ taskID: taskID.value, sessionID: caller.value })
      if (!shown.ok) return receiptFailure(mapLedgerFailure(shown.code, shown.detail))
      if (shown.value === null) return receiptFailure(invalid("the receipt has no visible task"))
      const built = taskView(shown.value, current.ledger)
      if ("failure" in built) return receiptFailure(built.failure)
      return {
        ok: true,
        task: built.view,
        capability: capabilityFor(built.view),
        controls: watchControls(built.view),
        alerts: alertsFor(shown.value.taskID),
        failure: null,
        continuePermit: received.value.continuePermit,
        duplicate: received.value.duplicate,
        seen: received.value.seen,
        refusalReason: received.value.refusalReason,
      }
    },

    correctionAuthority() {
      const current = ensure()
      const ledger = current.ledger
      if (ledger === undefined) return undefined
      return {
        liveTasks() {
          const listed = ledger.listActive()
          return listed.ok ? listed.value : []
        },
        stopInventory() {
          const listed = ledger.listOwned(options.activationID)
          return listed.ok
            ? { ok: true as const, tasks: listed.value }
            : { ok: false as const, reason: `${listed.code}: ${listed.detail}` }
        },
        beginExecutorStop(input) {
          return ledger.beginExecutorStop(input)
        },
        completeExecutorStop(input) {
          return ledger.completeExecutorStop(input)
        },
        snapshot(taskID) {
          const snapshot = ledger.correction(taskID)
          return snapshot.ok ? snapshot.value : undefined
        },
        isDelegatedTask(taskID) {
          const link = ledger.delegatedTaskLink(taskID)
          return !link.ok || link.value !== null
        },
        reserve(input) {
          return ledger.reserveCorrection(input)
        },
        claim(input) {
          return ledger.claimCorrection(input)
        },
        outcome(input) {
          return ledger.recordCorrectionOutcome(input)
        },
        abort(input) {
          return ledger.abortCorrection(input)
        },
        onChanged: notify,
      }
    },

    beginClosing() {
      closing = true
    },

    isClosing() {
      return closing
    },

    control(input) {
      if (closing) return failureOutcome(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return failureOutcome(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return failureOutcome(invalid(taskID.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return failureOutcome(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const controlled = current.ledger.control({
        taskId: taskID.value,
        callerSessionId: caller.value,
        expectedVersion: input.expectedVersion,
        operation: input.operation,
      })
      if (!controlled.ok) return failureOutcome(mapLedgerFailure(controlled.code, controlled.detail))
      if (input.operation === "pause") {
        try {
          const draining = options.onTaskPaused?.(controlled.value.task)
          if (draining !== undefined) void track(draining)
        } catch {
          // The pause is already committed; a fence failure must not undo it.
        }
      }
      if (controlled.value.changed) notify()
      if (isDelegatedChild(current.ledger, controlled.value.task, caller.value)) {
        return redactedDelegatedOutcome(controlled.value.changed)
      }
      const built = taskView(controlled.value.task, current.ledger)
      if ("failure" in built) return failureOutcome(built.failure)
      const task = built.view
      return {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: alertsFor(task.taskID),
        failure: null,
        created: false,
        duplicate: false,
        changed: controlled.value.changed,
      }
    },

    ack(input) {
      if (closing) return failureOutcome(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return failureOutcome(invalid(caller.reason))
      const alertID = readIdentifier(input.alertID, "alertID")
      if (!alertID.ok) return failureOutcome(invalid(alertID.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return failureOutcome(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const acked = current.ledger.ackAlert({
        alertID: alertID.value,
        callerSessionId: caller.value,
        at: options.now?.() ?? Date.now(),
      })
      if (!acked.ok) return failureOutcome(mapLedgerFailure(acked.code, acked.detail))
      if (acked.value.changed) notify()
      const shown = current.ledger.show({ taskID: acked.value.alert.taskID, sessionID: caller.value })
      if (!shown.ok) return failureOutcome(mapLedgerFailure(shown.code, shown.detail))
      if (shown.value === null) return failureOutcome(invalid("the alert has no visible task"))
      if (isDelegatedChild(current.ledger, shown.value, caller.value)) {
        return redactedDelegatedOutcome(acked.value.changed)
      }
      const built = taskView(shown.value, current.ledger)
      if ("failure" in built) return failureOutcome(built.failure)
      const task = built.view
      return {
        ok: true,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        alerts: alertsFor(task.taskID),
        failure: null,
        created: false,
        duplicate: false,
        changed: acked.value.changed,
      }
    },

    prepareGrant(input) {
      if (closing) return grantFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return grantFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return grantFailure(invalid(taskID.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return grantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const prepared = current.ledger.prepareCorrectionGrant({
        taskId: taskID.value,
        callerSessionId: caller.value,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        reviewSummary: WATCH_CORRECTION_TERMS,
        deployment: input.deployment,
        at: options.now?.() ?? Date.now(),
      })
      if (!prepared.ok) return grantFailure(mapLedgerFailure(prepared.code, prepared.detail))
      const shown = current.ledger.show({ taskID: taskID.value, sessionID: caller.value })
      if (!shown.ok) return grantFailure(mapLedgerFailure(shown.code, shown.detail))
      const built = shown.value === null ? undefined : taskView(shown.value, current.ledger)
      if (built !== undefined && "failure" in built) return grantFailure(built.failure)
      const task = built?.view ?? null
      return {
        ok: true,
        challenge: prepared.value,
        task,
        capability: capabilityFor(task),
        controls: watchControls(task),
        failure: null,
      }
    },

    confirmGrant(input) {
      if (closing) return grantFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return grantFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return grantFailure(invalid(taskID.reason))
      const challenge = readIdentifier(input.challenge, "challenge")
      if (!challenge.ok) return grantFailure(invalid(challenge.reason))
      const termsDigest = readIdentifier(input.termsDigest, "termsDigest")
      if (!termsDigest.ok) return grantFailure(invalid(termsDigest.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return grantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const confirmed = current.ledger.confirmCorrectionGrant({
        challenge: challenge.value,
        taskId: taskID.value,
        callerSessionId: caller.value,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        generation: input.generation,
        termsDigest: termsDigest.value,
        deployment: input.deployment,
        at: options.now?.() ?? Date.now(),
      })
      if (!confirmed.ok) return grantFailure(mapLedgerFailure(confirmed.code, confirmed.detail))
      notify()
      const built = taskView(confirmed.value.task, current.ledger)
      if ("failure" in built) return grantFailure(built.failure)
      return {
        ok: true,
        challenge: null,
        task: built.view,
        capability: capabilityFor(built.view),
        controls: watchControls(built.view),
        failure: null,
      }
    },

    downgradeGrant(input) {
      if (closing) return grantFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return grantFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return grantFailure(invalid(taskID.reason))
      const current = ensure()
      if (current.ledger === undefined) {
        return grantFailure(mapLedgerFailure(current.failure?.code ?? "ledger_error", current.failure?.detail ?? "unknown"))
      }
      const downgraded = current.ledger.downgradeCorrection({
        taskId: taskID.value,
        callerSessionId: caller.value,
        ownerActivation: options.activationID,
        expectedVersion: input.expectedVersion,
        at: options.now?.() ?? Date.now(),
      })
      if (!downgraded.ok) return grantFailure(mapLedgerFailure(downgraded.code, downgraded.detail))
      notify()
      const built = taskView(downgraded.value.task, current.ledger)
      if ("failure" in built) return grantFailure(built.failure)
      return {
        ok: true,
        challenge: null,
        task: built.view,
        capability: capabilityFor(built.view),
        controls: watchControls(built.view),
        failure: null,
      }
    },

    async viewRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return recoveryFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return recoveryFailure(invalid(taskID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readRecovery({
        callerSessionID: caller.value,
        taskID: taskID.value,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const { task, facts, gate } = read.value
      const review = recoveryReviewFor(
        task,
        input.mode,
        input.intent,
        input.deployment,
        gate.resultingWatchState,
        facts.delegatedChild,
      )
      const built = taskView(task, read.value.ledger)
      const delegated = delegatedRecoveryRefusal(facts)
      // A delegated child's content is not returned by the ordinary recovery
      // view; its authority belongs to the delegated branch.
      const taskResult = delegated !== null || "failure" in built ? null : built.view
      const typedEvidence = read.value.evidenceMissing
      const missingEvidence =
        delegated ??
        (gate.allowed
          ? null
          : typedEvidence !== null && isHostEvidenceGate(gate.stopReason)
            ? typedEvidence
            : gate.missingEvidence)
      // A read that found the task is a successful view even when recovery is
      // not ready: the caller needs the review and the missing fact, not an
      // empty error state.
      return {
        ok: true,
        challenge: null,
        task: taskResult,
        capability: watchCapability(),
        controls: watchControls(null),
        review,
        missingEvidence,
        failure: null,
      }
    },

    async prepareRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return recoveryFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return recoveryFailure(invalid(taskID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readRecovery({
        callerSessionID: caller.value,
        taskID: taskID.value,
        expectedVersion: input.expectedVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const { task, facts, gate, evidence, scope } = read.value
      const needsHost = input.mode === "limited-correction" || input.intent === "resume-monitoring"
      const hostEvidence = needsHost && evidence?.kind === "stable" ? evidence : null
      const review = recoveryReviewFor(
        task,
        input.mode,
        input.intent,
        input.deployment,
        gate.resultingWatchState,
        facts.delegatedChild,
      )
      const delegated = delegatedRecoveryRefusal(facts)
      if (delegated !== null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Ordinary recovery cannot transfer this task: ${delegated}.`,
          },
          review,
          delegated,
        )
      }
      if (input.mode === "limited-correction" && evidence?.kind !== "stable") {
        const reason = evidence?.kind === "missing" ? evidence.reason : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Limited correction needs verified fresh evidence; ${reason}.`),
          review,
          reason,
        )
      }
      if (!gate.allowed) {
        if (read.value.evidenceMissing !== null && isHostEvidenceGate(gate.stopReason)) {
          return recoveryFailure(
            unsupported(`Resume needs verified fresh evidence; ${read.value.evidenceMissing}.`),
            review,
            read.value.evidenceMissing,
          )
        }
        return recoveryFailure(recoveryGateFailure(gate.stopReason), review, gate.missingEvidence)
      }
      if (scope === null) {
        return recoveryFailure(
          unsupported("The current location and plugin scope cannot be verified."),
          review,
          "the current same host location and known plugin scope",
        )
      }
      const prepared = read.value.ledger.prepareRecovery({
        taskId: task.taskID,
        callerSessionId: caller.value,
        oldOwnerActivation: task.ownerActivation,
        oldGeneration: task.generation,
        expectedVersion: input.expectedVersion,
        newOwnerActivation: options.activationID,
        targetSessionId: task.targetSessionID,
        directory: scope.directory,
        peerScope: scope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        ...(hostEvidence === null
          ? {}
          : {
              hostContractVersion: hostEvidence.contractVersion ?? undefined,
              hostBootID: hostEvidence.boot ?? undefined,
              hostIncarnation: hostEvidence.incarnation ?? undefined,
              hostRevision: hostEvidence.revision ?? undefined,
              hostInboxFrontier: hostEvidence.inboxCursor ?? undefined,
              hostInboxOrdinal: hostEvidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: hostEvidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!prepared.ok) return recoveryFailure(mapLedgerFailure(prepared.code, prepared.detail), review)
      const built = taskView(task, read.value.ledger)
      return {
        ok: true,
        challenge: prepared.value,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review,
        missingEvidence: null,
        failure: null,
      }
    },

    async confirmRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const caller = readIdentifier(input.callerSessionID, "callerSessionID")
      if (!caller.ok) return recoveryFailure(invalid(caller.reason))
      const taskID = readIdentifier(input.taskID, "taskID")
      if (!taskID.ok) return recoveryFailure(invalid(taskID.reason))
      const challenge = readIdentifier(input.challenge, "challenge")
      if (!challenge.ok) return recoveryFailure(invalid(challenge.reason))
      const termsDigest = readIdentifier(input.termsDigest, "termsDigest")
      if (!termsDigest.ok) return recoveryFailure(invalid(termsDigest.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readRecovery({
        callerSessionID: caller.value,
        taskID: taskID.value,
        expectedVersion: input.expectedVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const { task, facts, gate, evidence, scope } = read.value
      const needsHost = input.mode === "limited-correction" || input.intent === "resume-monitoring"
      const hostEvidence = needsHost && evidence?.kind === "stable" ? evidence : null
      const review = recoveryReviewFor(
        task,
        input.mode,
        input.intent,
        input.deployment,
        gate.resultingWatchState,
        facts.delegatedChild,
      )
      const delegated = delegatedRecoveryRefusal(facts)
      if (delegated !== null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Ordinary recovery cannot transfer this task: ${delegated}.`,
          },
          review,
          delegated,
        )
      }
      if (input.mode === "limited-correction" && evidence?.kind !== "stable") {
        const reason = evidence?.kind === "missing" ? evidence.reason : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Limited correction needs verified fresh evidence; ${reason}.`),
          review,
          reason,
        )
      }
      if (!gate.allowed) {
        if (read.value.evidenceMissing !== null && isHostEvidenceGate(gate.stopReason)) {
          return recoveryFailure(
            unsupported(`Resume needs verified fresh evidence; ${read.value.evidenceMissing}.`),
            review,
            read.value.evidenceMissing,
          )
        }
        return recoveryFailure(recoveryGateFailure(gate.stopReason), review, gate.missingEvidence)
      }
      if (scope === null || facts.stop.closedAt === null) {
        return recoveryFailure(
          unsupported("The current location/scope or old quiescence proof cannot be verified."),
          review,
          "the current same host location, known plugin scope and closed quiescence proof",
        )
      }
      const currentTerms = recoveryTermsDigest({
        taskID: task.taskID,
        oldOwnerActivation: task.ownerActivation,
        oldGeneration: task.generation,
        expectedTaskVersion: task.version,
        newOwnerActivation: options.activationID,
        targetSessionID: task.targetSessionID,
        directory: scope.directory,
        peerScope: scope.peerScope,
        mode: input.mode,
        intent: input.intent,
        deployment: input.deployment ?? null,
        stopClosedAt: facts.stop.closedAt,
        hostContractVersion: hostEvidence?.contractVersion ?? null,
        hostBootID: hostEvidence?.boot ?? null,
        hostIncarnation: hostEvidence?.incarnation ?? null,
        hostRevision: hostEvidence?.revision ?? null,
        hostInboxFrontier: hostEvidence?.inboxCursor ?? null,
        hostInboxOrdinal: hostEvidence?.inboxOrdinal ?? null,
        hostInboxCoverage: hostEvidence?.coverage.inbox ?? null,
      })
      if (termsDigest.value !== currentTerms) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "The reviewed recovery terms changed; review the task again before confirming.",
            detail: "terms-mismatch",
          },
          review,
          "the reviewed recovery terms are no longer current",
        )
      }
      const confirmed = read.value.ledger.confirmRecovery({
        challenge: challenge.value,
        taskId: task.taskID,
        callerSessionId: caller.value,
        oldOwnerActivation: task.ownerActivation,
        oldGeneration: task.generation,
        expectedVersion: input.expectedVersion,
        newOwnerActivation: options.activationID,
        targetSessionId: task.targetSessionID,
        directory: scope.directory,
        peerScope: scope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        termsDigest: termsDigest.value,
        ...(hostEvidence === null
          ? {}
          : {
              hostContractVersion: hostEvidence.contractVersion ?? undefined,
              hostBootID: hostEvidence.boot ?? undefined,
              hostIncarnation: hostEvidence.incarnation ?? undefined,
              hostRevision: hostEvidence.revision ?? undefined,
              hostInboxFrontier: hostEvidence.inboxCursor ?? undefined,
              hostInboxOrdinal: hostEvidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: hostEvidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!confirmed.ok) return recoveryFailure(mapLedgerFailure(confirmed.code, confirmed.detail), review)
      notify()
      const built = taskView(confirmed.value.task, read.value.ledger)
      return {
        ok: true,
        challenge: null,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review,
        missingEvidence: null,
        failure: null,
      }
    },

    async viewDelegatedRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      const childID = readIdentifier(input.childTaskID, "childTaskID")
      if (!childID.ok) return recoveryFailure(invalid(childID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readDelegatedRecovery({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        childTaskID: childID.value,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const { review, authorized, child, ledger } = read.value
      const built = authorized ? taskView(child, ledger) : undefined
      return {
        ok: true,
        challenge: null,
        task: built !== undefined && !("failure" in built) ? built.view : null,
        capability: watchCapability(),
        controls: watchControls(null),
        review,
        missingEvidence: read.value.missingEvidence,
        failure: null,
      }
    },

    async prepareDelegatedRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      const childID = readIdentifier(input.childTaskID, "childTaskID")
      if (!childID.ok) return recoveryFailure(invalid(childID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readDelegatedRecovery({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        childTaskID: childID.value,
        expectedChildVersion: input.expectedVersion,
        expectedParentVersion: input.expectedParentVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const recoveryContext = read.value
      if (
        (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
        recoveryContext.evidence?.kind !== "stable"
      ) {
        const reason =
          recoveryContext.evidence?.kind === "missing"
            ? recoveryContext.evidence.reason
            : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Recovery needs verified fresh evidence; ${reason}.`),
          recoveryContext.review,
          reason,
        )
      }
      if (recoveryContext.waitOwnershipOnly) {
        return recoveryFailure(
          recoveryGateFailure("wait-ownership-unverified"),
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (!recoveryContext.authorized || recoveryContext.missingEvidence !== null || recoveryContext.scope === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Delegated recovery is not ready: ${recoveryContext.missingEvidence ?? "missing facts"}.`,
          },
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      const prepared = recoveryContext.ledger.prepareDelegatedRecovery({
        taskId: recoveryContext.child.taskID,
        callerSessionId: input.callerSessionID,
        oldOwnerActivation: recoveryContext.child.ownerActivation,
        oldGeneration: recoveryContext.child.generation,
        expectedVersion: input.expectedVersion,
        expectedParentVersion: input.expectedParentVersion,
        newOwnerActivation: recoveryContext.parent.ownerActivation,
        targetSessionId: recoveryContext.child.targetSessionID,
        directory: recoveryContext.scope.directory,
        peerScope: recoveryContext.scope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        ...(recoveryContext.evidence?.kind !== "stable"
          ? {}
          : {
              hostContractVersion: recoveryContext.evidence.contractVersion ?? undefined,
              hostBootID: recoveryContext.evidence.boot ?? undefined,
              hostIncarnation: recoveryContext.evidence.incarnation ?? undefined,
              hostRevision: recoveryContext.evidence.revision ?? undefined,
              hostInboxFrontier: recoveryContext.evidence.inboxCursor ?? undefined,
              hostInboxOrdinal: recoveryContext.evidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: recoveryContext.evidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!prepared.ok) return recoveryFailure(mapLedgerFailure(prepared.code, prepared.detail), recoveryContext.review)
      const expectedSource = recoveryContext.review.sourceGrants[0]
      if (
        expectedSource === undefined ||
        prepared.value.sourceGrantID !== expectedSource.grantID ||
        prepared.value.sourceGrantVersion !== expectedSource.version ||
        prepared.value.sourceGrantMode !== expectedSource.mode
      ) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "The source grant changed before the delegated challenge was issued; review it again.",
            detail: "source-changed",
          },
          recoveryContext.review,
          "the reviewed source grant changed",
        )
      }
      const built = taskView(recoveryContext.child, recoveryContext.ledger)
      return {
        ok: true,
        challenge: prepared.value,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review: recoveryContext.review,
        missingEvidence: null,
        failure: null,
      }
    },

    async confirmDelegatedRecovery(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      const childID = readIdentifier(input.childTaskID, "childTaskID")
      if (!childID.ok) return recoveryFailure(invalid(childID.reason))
      const challenge = readIdentifier(input.challenge, "challenge")
      if (!challenge.ok) return recoveryFailure(invalid(challenge.reason))
      const termsDigest = readIdentifier(input.termsDigest, "termsDigest")
      if (!termsDigest.ok) return recoveryFailure(invalid(termsDigest.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readDelegatedRecovery({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        childTaskID: childID.value,
        expectedChildVersion: input.expectedVersion,
        expectedParentVersion: input.expectedParentVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const recoveryContext = read.value
      if (
        (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
        recoveryContext.evidence?.kind !== "stable"
      ) {
        const reason =
          recoveryContext.evidence?.kind === "missing"
            ? recoveryContext.evidence.reason
            : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Recovery needs verified fresh evidence; ${reason}.`),
          recoveryContext.review,
          reason,
        )
      }
      if (recoveryContext.waitOwnershipOnly) {
        return recoveryFailure(
          recoveryGateFailure("wait-ownership-unverified"),
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (!recoveryContext.authorized || recoveryContext.missingEvidence !== null || recoveryContext.scope === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Delegated recovery is not ready: ${recoveryContext.missingEvidence ?? "missing facts"}.`,
          },
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      const confirmed = recoveryContext.ledger.confirmDelegatedRecovery({
        taskId: recoveryContext.child.taskID,
        callerSessionId: input.callerSessionID,
        oldOwnerActivation: recoveryContext.child.ownerActivation,
        oldGeneration: recoveryContext.child.generation,
        expectedVersion: input.expectedVersion,
        expectedParentVersion: input.expectedParentVersion,
        newOwnerActivation: recoveryContext.parent.ownerActivation,
        targetSessionId: recoveryContext.child.targetSessionID,
        directory: recoveryContext.scope.directory,
        peerScope: recoveryContext.scope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        challenge: challenge.value,
        termsDigest: termsDigest.value,
        ...(recoveryContext.evidence?.kind !== "stable"
          ? {}
          : {
              hostContractVersion: recoveryContext.evidence.contractVersion ?? undefined,
              hostBootID: recoveryContext.evidence.boot ?? undefined,
              hostIncarnation: recoveryContext.evidence.incarnation ?? undefined,
              hostRevision: recoveryContext.evidence.revision ?? undefined,
              hostInboxFrontier: recoveryContext.evidence.inboxCursor ?? undefined,
              hostInboxOrdinal: recoveryContext.evidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: recoveryContext.evidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!confirmed.ok) return recoveryFailure(mapLedgerFailure(confirmed.code, confirmed.detail), recoveryContext.review)
      notify()
      const built = taskView(confirmed.value.task, recoveryContext.ledger)
      return {
        ok: true,
        challenge: null,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review: recoveryContext.review,
        missingEvidence: null,
        failure: null,
      }
    },

    async viewParentCascade(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const read = await readParentCascade({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        ...(input.expectedParentVersion === undefined
          ? {}
          : { expectedParentVersion: input.expectedParentVersion }),
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const recoveryContext = read.value
      const built = recoveryContext.authorized ? taskView(recoveryContext.parent, recoveryContext.ledger) : undefined
      return {
        ok: true,
        challenge: null,
        task: built !== undefined && !("failure" in built) ? built.view : null,
        capability: watchCapability(),
        controls: watchControls(null),
        review: recoveryContext.review,
        missingEvidence: recoveryContext.missingEvidence,
        failure: null,
      }
    },

    async prepareParentCascade(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const reviewedDuties = captureCascadeDutySnapshot(parentID.value)
      if (reviewedDuties === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "The cascade stop duties are unreadable; review the cascade again.",
            detail: "stop-duty-unknown",
          },
          null,
          "cascade stop duties are unreadable",
        )
      }
      const read = await readParentCascade({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        expectedParentVersion: input.expectedVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const recoveryContext = read.value
      if (recoveryContext.waitOwnershipOnly) {
        return recoveryFailure(
          recoveryGateFailure("wait-ownership-unverified"),
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (!recoveryContext.authorized || recoveryContext.missingEvidence !== null || recoveryContext.parentScope === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Parent cascade is not ready: ${recoveryContext.missingEvidence ?? "missing facts"}.`,
          },
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (
        (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
        recoveryContext.evidence?.kind !== "stable"
      ) {
        const reason =
          recoveryContext.evidence?.kind === "missing"
            ? recoveryContext.evidence.reason
            : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Recovery needs verified fresh evidence; ${reason}.`),
          recoveryContext.review,
          reason,
        )
      }
      if (!sameCascadeDutySnapshot(reviewedDuties, captureCascadeDutySnapshot(parentID.value))) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "A child stop retry started during the cascade review; review it again.",
            detail: "stop-duty-changed",
          },
          recoveryContext.review,
          "a child stop duty changed",
        )
      }
      const prepared = recoveryContext.ledger.prepareParentCascade({
        parentTaskId: recoveryContext.parent.taskID,
        callerSessionId: input.callerSessionID,
        oldOwnerActivation: recoveryContext.parent.ownerActivation,
        oldGeneration: recoveryContext.parent.generation,
        expectedVersion: input.expectedVersion,
        newOwnerActivation: options.activationID,
        targetSessionId: recoveryContext.parent.targetSessionID,
        directory: recoveryContext.parentScope.directory,
        peerScope: recoveryContext.parentScope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        ...(recoveryContext.evidence?.kind !== "stable"
          ? {}
          : {
              hostContractVersion: recoveryContext.evidence.contractVersion ?? undefined,
              hostBootID: recoveryContext.evidence.boot ?? undefined,
              hostIncarnation: recoveryContext.evidence.incarnation ?? undefined,
              hostRevision: recoveryContext.evidence.revision ?? undefined,
              hostInboxFrontier: recoveryContext.evidence.inboxCursor ?? undefined,
              hostInboxOrdinal: recoveryContext.evidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: recoveryContext.evidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!prepared.ok) return recoveryFailure(mapLedgerFailure(prepared.code, prepared.detail), recoveryContext.review)
      if (
        !sameCascadeChildViews(recoveryContext.review.children, prepared.value.children) ||
        !sameCascadeSourceViews(recoveryContext.review.sourceGrants, prepared.value.sourceGrants)
      ) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "The reviewed child/source set changed before the cascade challenge was issued; review it again.",
            detail: "set-changed",
          },
          recoveryContext.review,
          "the reviewed child/source set changed",
        )
      }
      const built = taskView(recoveryContext.parent, recoveryContext.ledger)
      return {
        ok: true,
        challenge: prepared.value,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review: recoveryContext.review,
        missingEvidence: null,
        failure: null,
      }
    },

    async confirmParentCascade(input) {
      if (closing) return recoveryFailure(closingFailure())
      const parentID = readIdentifier(input.parentTaskID, "parentTaskID")
      if (!parentID.ok) return recoveryFailure(invalid(parentID.reason))
      const challenge = readIdentifier(input.challenge, "challenge")
      if (!challenge.ok) return recoveryFailure(invalid(challenge.reason))
      const termsDigest = readIdentifier(input.termsDigest, "termsDigest")
      if (!termsDigest.ok) return recoveryFailure(invalid(termsDigest.reason))
      if (input.deployment !== undefined && input.mode !== "limited-correction") {
        return recoveryFailure(invalid("alert recovery has no deployment declaration"))
      }
      if (input.mode === "limited-correction" && input.deployment === undefined) {
        return recoveryFailure(invalid("limited recovery needs the deployment declaration"))
      }
      const reviewedDuties = captureCascadeDutySnapshot(parentID.value)
      if (reviewedDuties === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "The cascade stop duties are unreadable; review the cascade again.",
            detail: "stop-duty-unknown",
          },
          null,
          "cascade stop duties are unreadable",
        )
      }
      const read = await readParentCascade({
        callerSessionID: input.callerSessionID,
        parentTaskID: parentID.value,
        expectedParentVersion: input.expectedVersion,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
      })
      if (!read.ok) return recoveryFailure(read.failure)
      const recoveryContext = read.value
      if (recoveryContext.waitOwnershipOnly) {
        return recoveryFailure(
          recoveryGateFailure("wait-ownership-unverified"),
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (!recoveryContext.authorized || recoveryContext.missingEvidence !== null || recoveryContext.parentScope === null) {
        return recoveryFailure(
          {
            code: "E_WATCH_INVALID_TRANSITION",
            reason: `Parent cascade is not ready: ${recoveryContext.missingEvidence ?? "missing facts"}.`,
          },
          recoveryContext.review,
          recoveryContext.missingEvidence,
        )
      }
      if (
        (input.mode === "limited-correction" || input.intent === "resume-monitoring") &&
        recoveryContext.evidence?.kind !== "stable"
      ) {
        const reason =
          recoveryContext.evidence?.kind === "missing"
            ? recoveryContext.evidence.reason
            : "fresh typed evidence is unavailable"
        return recoveryFailure(
          unsupported(`Recovery needs verified fresh evidence; ${reason}.`),
          recoveryContext.review,
          reason,
        )
      }
      if (!sameCascadeDutySnapshot(reviewedDuties, captureCascadeDutySnapshot(parentID.value))) {
        return recoveryFailure(
          {
            code: "E_WATCH_STALE",
            reason: "A child stop retry started during the cascade review; review it again.",
            detail: "stop-duty-changed",
          },
          recoveryContext.review,
          "a child stop duty changed",
        )
      }
      const confirmed = recoveryContext.ledger.confirmParentCascade({
        parentTaskId: recoveryContext.parent.taskID,
        callerSessionId: input.callerSessionID,
        oldOwnerActivation: recoveryContext.parent.ownerActivation,
        oldGeneration: recoveryContext.parent.generation,
        expectedVersion: input.expectedVersion,
        newOwnerActivation: options.activationID,
        targetSessionId: recoveryContext.parent.targetSessionID,
        directory: recoveryContext.parentScope.directory,
        peerScope: recoveryContext.parentScope.peerScope,
        mode: input.mode,
        intent: input.intent,
        ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
        challenge: challenge.value,
        termsDigest: termsDigest.value,
        ...(recoveryContext.evidence?.kind !== "stable"
          ? {}
          : {
              hostContractVersion: recoveryContext.evidence.contractVersion ?? undefined,
              hostBootID: recoveryContext.evidence.boot ?? undefined,
              hostIncarnation: recoveryContext.evidence.incarnation ?? undefined,
              hostRevision: recoveryContext.evidence.revision ?? undefined,
              hostInboxFrontier: recoveryContext.evidence.inboxCursor ?? undefined,
              hostInboxOrdinal: recoveryContext.evidence.inboxOrdinal ?? undefined,
              hostInboxCoverage: recoveryContext.evidence.coverage.inbox,
            }),
        at: options.now?.() ?? Date.now(),
      })
      if (!confirmed.ok) return recoveryFailure(mapLedgerFailure(confirmed.code, confirmed.detail), recoveryContext.review)
      retireCascadeChildRoots(confirmed.value.parent, confirmed.value.children, reviewedDuties)
      notify()
      const built = taskView(confirmed.value.parent, recoveryContext.ledger)
      return {
        ok: true,
        challenge: null,
        task: "failure" in built ? null : built.view,
        capability: watchCapability(),
        controls: watchControls(null),
        review: recoveryContext.review,
        missingEvidence: null,
        failure: null,
      }
    },

    liveTasks() {
      const current = ensure()
      if (current.ledger === undefined) return []
      const listed = current.ledger.listActive()
      return listed.ok ? listed.value : []
    },

    upsertAlert(input) {
      const current = ensure()
      if (current.ledger === undefined) return undefined
      const result = current.ledger.upsertAlert(input)
      return result.ok ? result.value : undefined
    },

    resolveAlert(input) {
      const current = ensure()
      if (current.ledger === undefined) return false
      const result = current.ledger.resolveAlert(input)
      return result.ok ? result.value.changed : false
    },

    alertsFor,

    async notificationFor(sessionID) {
      if (options.sessionAtLocation === undefined) return undefined
      if (!(await options.sessionAtLocation(sessionID))) return undefined
      const current = ensure()
      if (current.ledger === undefined) return undefined
      // Only the session's own target task belongs in its next normal context;
      // a parent does not receive a delegated child's notice through this hook.
      const shown = current.ledger.ownTask(sessionID)
      if (!shown.ok || shown.value === null) return undefined
      const task = shown.value
      if (task.watchState === "ended" || task.taskState === "completed") return undefined
      const built = taskView(task, current.ledger)
      if ("failure" in built) return undefined
      return protocolNotice(built.view)
    },

    fenceTaskForStop(input) {
      // The primary root is recorded before any ledger/relationship lookup. A
      // ledger outage or unreadable relation must not erase the stopping duty.
      const previous = taskServiceFences.get(input.taskID)
      let root: ServiceRootFence
      if (
        previous !== undefined &&
        previous.rootOwnerActivation === input.ownerActivation &&
        previous.rootGeneration === input.generation
      ) {
        root = previous
      } else if (previous !== undefined) {
        // A late coordinator with a different binding may replace the root only
        // after the real task proves that binding; otherwise the newer root stays.
        const current = ensure()
        if (current.ledger === undefined) {
          previous.relations = "unknown"
          return { ok: false, reason: "the watch ledger is unavailable during the task fence" }
        }
        const facts = current.ledger.recoveryFacts(input.taskID)
        if (!facts.ok) {
          previous.relations = "unknown"
          return { ok: false, reason: "the root task binding is unreadable during the task fence" }
        }
        if (
          facts.value.task.ownerActivation !== input.ownerActivation ||
          facts.value.task.generation !== input.generation
        ) {
          return { ok: false, reason: "the task fence does not match the current root binding" }
        }
        root = {
          rootTaskID: input.taskID,
          rootOwnerActivation: input.ownerActivation,
          rootGeneration: input.generation,
          participants: new Map(),
          relations: "unknown",
          dutyRevision: 0,
        }
      } else {
        root = {
          rootTaskID: input.taskID,
          rootOwnerActivation: input.ownerActivation,
          rootGeneration: input.generation,
          participants: new Map(),
          relations: "unknown",
          dutyRevision: 0,
        }
      }
      // A new or retried pause duty invalidates an older cascade retirement and
      // advances the duty token observed by an in-flight parent confirm.
      root.dutyRevision += 1
      delete root.cascadeRetirement
      // Same-root retry merges participants; it never drops a previous duty.
      root.participants.set(input.taskID, {
        ownerActivation: input.ownerActivation,
        generation: input.generation,
      })
      root.relations = "unknown"
      taskServiceFences.set(input.taskID, root)

      const current = ensure()
      if (current.ledger === undefined) {
        return { ok: false, reason: "the watch ledger is unavailable during the task fence" }
      }
      const related = relatedTaskIDs(input.taskID)
      if (!related.ok) return { ok: false, reason: related.reason }
      for (const id of related.ids) {
        if (id === input.taskID) continue
        const facts = current.ledger.recoveryFacts(id)
        if (!facts.ok) {
          return { ok: false, reason: `a related task binding is unreadable: ${facts.code}: ${facts.detail}` }
        }
        root.participants.set(id, {
          ownerActivation: facts.value.task.ownerActivation,
          generation: facts.value.task.generation,
        })
      }
      root.relations = "known"
      return { ok: true, reason: null }
    },

    async settleTaskForStop(taskID, timeoutMs = 5_000) {
      const root = taskServiceFences.get(taskID)
      if (root === undefined) {
        const related = relatedTaskIDs(taskID)
        if (!related.ok) return { drained: false, timedOut: false, pending: 0 }
        const pending = new Set<Promise<unknown>>()
        for (const id of related.ids) {
          for (const run of taskOperationRuns.get(id) ?? []) pending.add(run)
        }
        if (pending.size === 0) return { drained: true, timedOut: false, pending: 0 }
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs)
        })
        const drained = await Promise.race([
          Promise.allSettled([...pending]).then(() => true),
          timeout,
        ])
        if (timer !== undefined) clearTimeout(timer)
        return { drained, timedOut: !drained, pending: pending.size }
      }
      if (root.relations !== "known") {
        // Primary completion is not total completion. No proof may be written
        // until a controlled fence retry rebuilds the relation set.
        return { drained: false, timedOut: false, pending: 0 }
      }
      const pending = new Set<Promise<unknown>>()
      for (const id of root.participants.keys()) {
        for (const run of taskOperationRuns.get(id) ?? []) pending.add(run)
      }
      if (pending.size === 0) return { drained: true, timedOut: false, pending: 0 }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })
      const drained = await Promise.race([
        Promise.allSettled([...pending]).then(() => true),
        timeout,
      ])
      if (timer !== undefined) clearTimeout(timer)
      return { drained, timedOut: !drained, pending: pending.size }
    },

    dispose() {
      closing = true
      closed = true
      state?.ledger?.close()
      state = undefined
    },
  }

  return {
    ...application,
    delegate: (input) => {
      if (isTaskServiceFenced(relatedTaskIDs(input.parentTaskID), input.parentTaskID)) {
        return Promise.resolve(failureOutcome(unsupported("A task stop is fencing this parent; no delegation was accepted.")))
      }
      return track(trackTaskOperation([input.parentTaskID], application.delegate(input)))
    },
    prepareDelegationGrant: (input) => {
      if (isTaskServiceFenced(relatedTaskIDs(input.parentTaskID), input.parentTaskID)) {
        return Promise.resolve(delegationGrantFailure(unsupported("A task stop is fencing this parent; no grant was prepared.")))
      }
      return track(trackTaskOperation([input.parentTaskID], application.prepareDelegationGrant(input)))
    },
    confirmDelegationGrant: (input) => {
      if (isTaskServiceFenced(relatedTaskIDs(input.parentTaskID), input.parentTaskID)) {
        return Promise.resolve(delegationGrantFailure(unsupported("A task stop is fencing this parent; no grant was confirmed.")))
      }
      return track(trackTaskOperation([input.parentTaskID], application.confirmDelegationGrant(input)))
    },
    revokeDelegationGrant: (input) =>
      track(trackTaskOperation([input.parentTaskID], application.revokeDelegationGrant(input))),
    delegationView: (input) => track(application.delegationView(input)),
    viewRecovery: (input) => track(application.viewRecovery(input)),
    prepareRecovery: (input) => {
      if (closing) return Promise.resolve(recoveryFailure(closingFailure()))
      const fenced =
        input.intent === "resume-monitoring"
          ? !isTaskServiceFenceResumeReady(input.taskID)
          : isTaskServiceFenced(relatedTaskIDs(input.taskID), input.taskID)
      if (fenced) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this task; no recovery was prepared.")))
      }
      return track(trackTaskOperation([input.taskID], application.prepareRecovery(input)))
    },
    confirmRecovery: (input) => {
      if (closing) return Promise.resolve(recoveryFailure(closingFailure()))
      const fenced =
        input.intent === "resume-monitoring"
          ? !isTaskServiceFenceResumeReady(input.taskID)
          : isTaskServiceFenced(relatedTaskIDs(input.taskID), input.taskID)
      if (fenced) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this task; no recovery was confirmed.")))
      }
      return track(trackTaskOperation([input.taskID], application.confirmRecovery(input)))
    },
    viewDelegatedRecovery: (input) => track(application.viewDelegatedRecovery(input)),
    prepareDelegatedRecovery: (input) => {
      const ids = [input.parentTaskID, input.childTaskID]
      if (!isDelegatedChildRecoveryReady(input.parentTaskID, input.childTaskID)) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this parent/child; no delegated recovery was prepared.")))
      }
      return track(trackTaskOperation(ids, application.prepareDelegatedRecovery(input)))
    },
    confirmDelegatedRecovery: (input) => {
      const ids = [input.parentTaskID, input.childTaskID]
      if (!isDelegatedChildRecoveryReady(input.parentTaskID, input.childTaskID)) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this parent/child; no delegated recovery was confirmed.")))
      }
      return track(trackTaskOperation(ids, application.confirmDelegatedRecovery(input)))
    },
    viewParentCascade: (input) => track(application.viewParentCascade(input)),
    prepareParentCascade: (input) => {
      if (!isDelegatedParentCascadeReady(input.parentTaskID)) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this parent; no cascade was prepared.")))
      }
      return track(trackTaskOperation([input.parentTaskID], application.prepareParentCascade(input)))
    },
    confirmParentCascade: (input) => {
      if (!isDelegatedParentCascadeReady(input.parentTaskID)) {
        return Promise.resolve(recoveryFailure(unsupported("A task stop is fencing this parent; no cascade was confirmed.")))
      }
      return track(trackTaskOperation([input.parentTaskID], application.confirmParentCascade(input)))
    },
    prepareGrant: (input) => {
      if (isTaskServiceFenced(relatedTaskIDs(input.taskID), input.taskID)) {
        return grantFailure(unsupported("A task stop is fencing this task; no correction grant was prepared."))
      }
      return application.prepareGrant(input)
    },
    confirmGrant: (input) => {
      if (isTaskServiceFenced(relatedTaskIDs(input.taskID), input.taskID)) {
        return grantFailure(unsupported("A task stop is fencing this task; no correction grant was confirmed."))
      }
      return application.confirmGrant(input)
    },
    downgradeGrant: (input) => application.downgradeGrant(input),
    receipt: (input) => track(trackTaskOperation([input.taskID], application.receipt(input))),
    async settled(timeoutMs = 10_000) {
      const pending = [...inFlight]
      if (pending.length === 0) return { drained: true, timedOut: false, pending: 0 }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })
      const drained = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        timeout,
      ])
      if (timer !== undefined) clearTimeout(timer)
      return { drained, timedOut: !drained, pending: inFlight.size }
    },
    async whenSettled() {
      await Promise.allSettled([...inFlight])
    },
  }
}

function protocolNotice(task: WatchTaskView): string {
  const correction = task.correction
  const stop =
    correction.stop === null
      ? ""
      : ` Stop: ${correction.stop.reason}${correction.stop.missingEvidence === null ? "" : ` (${correction.stop.missingEvidence})`}.`
  const pending =
    correction.pending === null
      ? ""
      : " If a correction prompt for this task arrived, use its concrete taskID, attemptID and correlation with the `receipt` operation. The correlation is never in this notice or in `show`; a receipt is not recovery."
  return [
    "[session-peers watch]",
    `A watched task is enrolled for this session: ${task.taskID} (state version ${task.version}).`,
    `Task state: ${task.taskState}. Supervision: ${task.watchState}. Authorization: ${task.mode === "alert" ? "alert-only" : "limited-correction"}.`,
    `Automatic correction: ${correction.actual}; ${correction.actualReason}${stop}`,
    "Automatic policy: up to three permanent attempts for this task, with a fixed problem window and post-attempt observation; no quota reset.",
    correction.actual === "ready"
      ? "Each queue still requires every safety and time-policy gate; manual correction and direct/model-facing transfer or resume actions remain unavailable. A human may review a separate controlled recovery path for an eligible alert-mode task; that grants no model authority, and resume/limited recovery still require a verified fresh observation baseline."
      : "The automatic gate is closed right now, so no queue is sent at this time; the automatic correction path exists and still requires both its runtime gates and the task's safety gates (grant, attempts, task state, waits/observation). The correction reason above and any stop detail carry the specific cause.",
    "The task goal is not repeated in this system notice; read it with",
    `peers({ action: "watch", watch: { operation: "show", taskID: ${JSON.stringify(task.taskID)} } }) when needed.`,
    "This notice is not a request to start a new turn. Report only a real state change or new result:",
    `peers({ action: "watch", watch: { operation: "report", taskID: ${JSON.stringify(task.taskID)}, expectedVersion: ${task.version}, reportId: "<new id>", kind: "begin|progress|waiting|blocked|completed", evidence: { ... } } })`,
    "begin needs no evidence; progress/completed need summary and reference; waiting needs waitKind, waitFor, reason and reference; blocked needs reason.",
    "A waiting report may add waitID and waitUntil; a later report clears only the named wait with clearsWaitID plus clearEvidence.",
    "Reporting completion ends supervision because the task is done. Do not repeat completed side effects to report." + pending,
  ].join("\n")
}

function closingFailure(): WatchFailure {
  return { code: "E_WATCH_UNAVAILABLE", reason: "The watch application is closing; no action was taken." }
}

function invalid(reason: string): WatchFailure {
  return { code: "E_WATCH_INVALID", reason }
}

function unsupported(reason: string): WatchFailure {
  return { code: "E_WATCH_UNSUPPORTED", reason }
}

function recoveryChildView(
  child: DelegatedChildRecord,
  facts: RecoveryFacts,
  sourceGrantState: "granted" | "revoked",
): RecoveryCascadeChildView {
  const derived = facts.grant
  return {
    taskID: child.task.taskID,
    targetSessionID: child.task.targetSessionID,
    ownerActivation: child.task.ownerActivation,
    generation: child.task.generation,
    version: child.task.version,
    watchState: child.task.watchState,
    taskState: child.task.taskState,
    stopClosedAt: facts.stop.closedAt,
    sourceGrantID: child.link.grantID,
    sourceGrantVersion: child.link.grantVersion,
    sourceGrantState,
    derivedGrantID: derived?.grantID ?? null,
    derivedGrantVersion: derived?.version ?? null,
    derivedGrantState: derived?.state ?? null,
    goal: null,
  }
}

function recoverySourceGrantView(grant: DelegationGrantRecord): RecoverySourceGrantView {
  return {
    grantID: grant.grantID,
    version: grant.version,
    targetSessionID: grant.scopeTargetSessionID,
    mode: grant.mode,
  }
}

function delegatedReviewFor(
  parent: WatchTaskRecord,
  child: WatchTaskRecord,
  source: DelegationGrantRecord | null,
  mode: WatchMode,
  intent: RecoveryIntent,
  deployment: "single-host-same-location" | undefined,
  ownerActivation: string,
  resultingWatchState: "active" | "paused" | null,
): RecoveryReviewView {
  return {
    terms: WATCH_DELEGATED_RECOVERY_TERMS,
    branch: "child-rebind",
    newOwnerActivation: ownerActivation,
    newOwnerDescription: "this plugin instance at this location",
    intent,
    resultingWatchState,
    targetSessionID: child.targetSessionID,
    goal: child.goal,
    mode,
    deployment: deployment ?? null,
    expectedTaskVersion: child.version,
    expectedParentVersion: parent.version,
    oldOwnerActivation: child.ownerActivation,
    oldGeneration: child.generation,
    parentTaskID: parent.taskID,
    childTaskID: child.taskID,
    children: [],
    sourceGrants: source === null ? [] : [recoverySourceGrantView(source)],
  }
}

function cascadeReviewFor(
  parent: WatchTaskRecord,
  mode: WatchMode,
  intent: RecoveryIntent,
  deployment: "single-host-same-location" | undefined,
  ownerActivation: string,
  children: readonly RecoveryCascadeChildView[],
  sourceGrants: readonly RecoverySourceGrantView[],
): RecoveryReviewView {
  return {
    terms: WATCH_PARENT_CASCADE_TERMS,
    branch: "parent-cascade",
    newOwnerActivation: ownerActivation,
    newOwnerDescription: "this plugin instance at this location",
    intent,
    resultingWatchState: parent.watchState === "paused" ? "paused" : "active",
    targetSessionID: parent.targetSessionID,
    goal: parent.goal,
    mode,
    deployment: deployment ?? null,
    expectedTaskVersion: parent.version,
    expectedParentVersion: null,
    oldOwnerActivation: parent.ownerActivation,
    oldGeneration: parent.generation,
    parentTaskID: parent.taskID,
    childTaskID: null,
    children,
    sourceGrants,
  }
}

function sameCascadeChildViews(
  left: readonly RecoveryCascadeChildView[],
  right: readonly {
    readonly taskID: string
    readonly targetSessionID: string
    readonly ownerActivation: string
    readonly generation: number
    readonly version: number
    readonly watchState: "active" | "paused" | "ended"
    readonly taskState: "not-started" | "in-progress" | "waiting" | "blocked" | "completed"
    readonly stopClosedAt: number
    readonly sourceGrantID: string
    readonly sourceGrantVersion: number
    readonly sourceGrantState: "granted" | "revoked"
    readonly derivedGrantID: string | null
    readonly derivedGrantVersion: number | null
    readonly derivedGrantState: "granted" | "revoked" | null
  }[],
): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort((a, b) => a.taskID.localeCompare(b.taskID))
  const sortedRight = [...right].sort((a, b) => a.taskID.localeCompare(b.taskID))
  return sortedLeft.every((child, index) => {
    const other = sortedRight[index]
    return (
      other !== undefined &&
      child.taskID === other.taskID &&
      child.targetSessionID === other.targetSessionID &&
      child.ownerActivation === other.ownerActivation &&
      child.generation === other.generation &&
      child.version === other.version &&
      child.watchState === other.watchState &&
      child.taskState === other.taskState &&
      child.stopClosedAt === other.stopClosedAt &&
      child.sourceGrantID === other.sourceGrantID &&
      child.sourceGrantVersion === other.sourceGrantVersion &&
      child.sourceGrantState === other.sourceGrantState &&
      child.derivedGrantID === other.derivedGrantID &&
      child.derivedGrantVersion === other.derivedGrantVersion &&
      child.derivedGrantState === other.derivedGrantState
    )
  })
}

function sameCascadeSourceViews(
  left: readonly RecoverySourceGrantView[],
  right: readonly RecoverySourceGrantView[],
): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort((a, b) => a.grantID.localeCompare(b.grantID))
  const sortedRight = [...right].sort((a, b) => a.grantID.localeCompare(b.grantID))
  return sortedLeft.every((grant, index) => {
    const other = sortedRight[index]
    return (
      other !== undefined &&
      grant.grantID === other.grantID &&
      grant.version === other.version &&
      grant.targetSessionID === other.targetSessionID &&
      grant.mode === other.mode
    )
  })
}

function sameCascadeBinding(
  left: {
    readonly parent: WatchTaskRecord
    readonly parentFacts: RecoveryFacts
    readonly children: readonly DelegatedChildRecord[]
    readonly grants: readonly DelegationGrantRecord[]
    readonly childFacts: ReadonlyMap<string, RecoveryFacts>
  },
  right: {
    readonly parent: WatchTaskRecord
    readonly parentFacts: RecoveryFacts
    readonly children: readonly DelegatedChildRecord[]
    readonly grants: readonly DelegationGrantRecord[]
    readonly childFacts: ReadonlyMap<string, RecoveryFacts>
  },
): boolean {
  if (!sameTaskBinding(left.parent, right.parent)) return false
  if (!sameRecoveryFacts(left.parentFacts, right.parentFacts)) return false
  if (left.children.length !== right.children.length) return false
  for (let index = 0; index < left.children.length; index += 1) {
    const before = left.children[index]
    const after = right.children[index]
    if (before === undefined || after === undefined) return false
    if (!sameTaskBinding(before.task, after.task)) return false
    if (before.link.grantID !== after.link.grantID || before.link.grantVersion !== after.link.grantVersion) {
      return false
    }
    const beforeFacts = left.childFacts.get(before.task.taskID)
    const afterFacts = right.childFacts.get(after.task.taskID)
    if (beforeFacts === undefined || afterFacts === undefined) return false
    if (!sameRecoveryFacts(beforeFacts, afterFacts)) return false
  }
  const leftGrants = left.grants.filter((grant) => grant.state === "granted")
  const rightGrants = right.grants.filter((grant) => grant.state === "granted")
  if (leftGrants.length !== rightGrants.length) return false
  for (let index = 0; index < leftGrants.length; index += 1) {
    const before = leftGrants[index]
    const after = rightGrants[index]
    if (before === undefined || after === undefined) return false
    if (
      before.grantID !== after.grantID ||
      before.version !== after.version ||
      before.scopeTargetSessionID !== after.scopeTargetSessionID ||
      before.mode !== after.mode
    ) {
      return false
    }
  }
  return true
}

function sameRecoveryFacts(left: RecoveryFacts, right: RecoveryFacts): boolean {
  return (
    left.stop.state === right.stop.state &&
    left.stop.ownerActivation === right.stop.ownerActivation &&
    left.stop.generation === right.stop.generation &&
    left.stop.closedAt === right.stop.closedAt &&
    left.attemptOpen === right.attemptOpen &&
    left.sessionUnresolved === right.sessionUnresolved &&
    (left.grant === null || right.grant === null
      ? left.grant === right.grant
      : left.grant.grantID === right.grant.grantID &&
        left.grant.version === right.grant.version &&
        left.grant.state === right.grant.state)
  )
}

function sameTaskBinding(left: WatchTaskRecord, right: WatchTaskRecord): boolean {
  return (
    left.taskID === right.taskID &&
    left.initiatorSessionID === right.initiatorSessionID &&
    left.targetSessionID === right.targetSessionID &&
    left.ownerActivation === right.ownerActivation &&
    left.generation === right.generation &&
    left.version === right.version
  )
}

function sameSessionFact(
  left: { readonly parentID: string | null; readonly directory: string } | null,
  right: { readonly parentID: string | null; readonly directory: string } | null,
): boolean {
  if (left === null || right === null) return left === right
  return left.parentID === right.parentID && left.directory === right.directory
}

function sameRecoveryScope(left: RecoveryScopeFacts | null, right: RecoveryScopeFacts | null): boolean {
  if (left === null || right === null) return left === right
  // A disappearing freshness token is not a downgrade to value comparison.
  if ((left.version === undefined) !== (right.version === undefined)) return false
  if (left.version !== undefined && right.version !== undefined && left.version !== right.version) {
    return false
  }
  return left.directory === right.directory && left.peerScope === right.peerScope
}

const isHostEvidenceGate = (reason: RecoveryStopReason | null): boolean =>
  reason === "host-contract-missing" ||
  reason === "host-untrusted" ||
  reason === "host-gap" ||
  reason === "host-incarnation-mismatch" ||
  reason === "resume-host-unready"

function recoveryGateFailure(reason: RecoveryStopReason | null): WatchFailure {
  switch (reason) {
    case null:
      return invalid("Recovery is not allowed for this task.")
    case "closing":
      return closingFailure()
    case "task-ended":
      return { code: "E_WATCH_ENDED", reason: "The watch has ended; recovery cannot resurrect it." }
    case "task-completed":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: "The task is completed; recovery cannot reopen finished work.",
      }
    case "old-owner-mismatch":
    case "old-generation-mismatch":
    case "task-version-stale":
    case "terms-mismatch":
      return {
        code: "E_WATCH_STALE",
        reason: "The task, old owner/generation or reviewed terms changed; review it again.",
      }
    case "stop-proof-missing":
    case "stop-proof-pending":
    case "stop-proof-binding":
    case "stop-proof-unclosed":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: "The old executor has no matching closed quiescence proof; the task stays safely paused.",
      }
    case "pending-attempt":
    case "session-unresolved":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: "An unresolved attempt or receipt still exists; resolve it before recovery.",
      }
    case "new-owner-invalid":
    case "new-owner-same":
      return {
        code: "E_WATCH_INVALID",
        reason: "The new owner must be this plugin instance and must differ from the old owner.",
      }
    case "resume-active":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: "A same-activation resume requires an already paused task.",
      }
    case "wait-ownership-unverified":
      return {
        code: "E_WATCH_UNSUPPORTED",
        reason:
          "Alert transfer-only recovery requires a trusted wait-ownership proof that excludes a new pending wait; this build cannot provide one, so the watch is unchanged.",
      }
    case "reported-wait-open":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: "An uncleared reported wait still blocks resume; clear the matching wait and review again.",
      }
    case "target-mismatch":
    case "location-mismatch":
    case "scope-mismatch":
    case "mode-invalid":
    case "intent-invalid":
    case "deployment-required":
      return { code: "E_WATCH_INVALID", reason: `Recovery review is invalid: ${reason}.` }
    case "location-unknown":
    case "scope-unknown":
      return {
        code: "E_WATCH_UNSUPPORTED",
        reason: "The current host location and plugin scope cannot be verified.",
      }
    case "host-contract-missing":
    case "host-untrusted":
    case "host-gap":
    case "host-incarnation-mismatch":
    case "resume-host-unready":
      return {
        code: "E_WATCH_UNSUPPORTED",
        reason: "A verified host observation baseline is not available; no recovery was attempted.",
      }
  }
}

function receiptFailure(failure: WatchFailure): WatchReceiptOutcome {
  return {
    ok: false,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    alerts: emptyWatchAlerts(false, failure.reason),
    failure,
    continuePermit: false,
    duplicate: false,
    seen: false,
    refusalReason: null,
  }
}

function tryRecovery(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  callerSessionId: string,
  reportID: string,
  reference: string,
  at: number,
  notify: () => void,
): void {
  const snapshot = ledger.correction(task.taskID)
  if (!snapshot.ok) return
  const receipted = snapshot.value.attempts.find(
    (attempt) => attempt.phase === "receipted" && isCorrectionAttemptOpen(attempt),
  )
  if (receipted === undefined) return
  const recovered = ledger.recordCorrectionRecovery({
    taskId: task.taskID,
    reservationId: receipted.reservationID,
    callerSessionId,
    progressReportId: reportID,
    resultReference: reference,
    generation: task.generation,
    at,
  })
  if (recovered.ok) notify()
}

function grantFailure(failure: WatchFailure): WatchGrantOutcome {
  return {
    ok: false,
    challenge: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    failure,
  }
}

/**
 * A successful control/ack for a delegated child must not return the child's
 * goal or report rows to the parent before the delegation view re-authorizes
 * them. The mutation facts are kept; the content is not.
 */
function redactedDelegatedOutcome(changed: boolean): WatchOutcome {
  return {
    ok: true,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    alerts: emptyWatchAlerts(true, null),
    failure: null,
    created: false,
    duplicate: false,
    changed,
  }
}

function failureOutcome(failure: WatchFailure): WatchOutcome {
  return {
    ok: false,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    alerts: emptyWatchAlerts(false, failure.reason),
    failure,
    created: false,
    duplicate: false,
    changed: false,
  }
}

function isDelegatedChild(ledger: WatchLedger, task: WatchTaskRecord, sessionID: string): boolean {
  if (task.targetSessionID === sessionID) return false
  const link = ledger.delegatedTaskLink(task.taskID)
  // A failed link read cannot prove this is an ordinary self task; redact.
  return !link.ok || link.value !== null
}

function readDelegationScopeText(value: string, field: string): Checked<string> {
  return readDelegationScope(value, field)
}

interface DelegationGrantRequest {
  readonly callerSessionID: string
  readonly parentTaskID: string
  readonly expectedVersion: number
  readonly targetSessionID: string
  readonly mode: WatchMode
  readonly deployment?: "single-host-same-location"
}

function readDelegationGrantRequest(input: {
  readonly callerSessionID: string
  readonly parentTaskID: string
  readonly expectedVersion: number
  readonly targetSessionID: string
  readonly mode: WatchMode | string
  readonly deployment?: "single-host-same-location"
}): Checked<DelegationGrantRequest> {
  const caller = readIdentifier(input.callerSessionID, "callerSessionID")
  if (!caller.ok) return caller
  const parent = readIdentifier(input.parentTaskID, "parentTaskID")
  if (!parent.ok) return parent
  const target = readIdentifier(input.targetSessionID, "targetSessionID")
  if (!target.ok) return target
  const mode = readDelegationMode(input.mode)
  if (!mode.ok) return mode
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    return { ok: false, reason: "expectedVersion must be a positive integer" }
  }
  if (input.deployment !== undefined && input.deployment !== "single-host-same-location") {
    return { ok: false, reason: "deployment must be single-host-same-location" }
  }
  return {
    ok: true,
    value: {
      callerSessionID: caller.value,
      parentTaskID: parent.value,
      expectedVersion: input.expectedVersion,
      targetSessionID: target.value,
      mode: mode.value,
      ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
    },
  }
}

function delegationFailure(stopReason: DelegationStopReason | null, missingEvidence: string | null): WatchFailure {
  const reason = missingEvidence ?? stopReason ?? "the delegation request is not allowed"
  switch (stopReason) {
    case "parent-not-direct":
    case "parent-unknown":
      return {
        code: "E_WATCH_CALLER_MISMATCH",
        reason: `The host does not prove the requested direct parent: ${reason}`,
      }
    case "grant-stale":
    case "parent-version-stale":
    case "authority-unknown":
      return { code: "E_WATCH_STALE", reason: `The delegation facts changed or are unknown: ${reason}` }
    case "closing":
      return closingFailure()
    case "parent-not-self":
      return {
        code: "E_WATCH_INVALID_TRANSITION",
        reason: `Only a self-enrolled parent task may delegate, one level: ${reason}`,
      }
    case "child-completed":
    case "child-busy":
      return { code: "E_WATCH_INVALID_TRANSITION", reason: `The child cannot be enrolled now: ${reason}` }
    case "grant-active":
      return { code: "E_WATCH_INVALID_TRANSITION", reason: `A delegation grant is already active: ${reason}` }
    default:
      return { code: "E_WATCH_UNSUPPORTED", reason: `The delegation request is refused: ${reason}` }
  }
}

function delegationGrantFailure(failure: WatchFailure): WatchDelegationGrantOutcome {
  return {
    ok: false,
    challenge: null,
    grant: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    review: {
      delegationTerms: WATCH_DELEGATION_TERMS,
      correctionTerms: WATCH_CORRECTION_TERMS,
      deploymentRequired: false,
      derivesCorrectionGrant: false,
    },
    failure,
  }
}

function delegationGrantSuccess(task: WatchTaskView | null): WatchDelegationGrantOutcome {
  return {
    ok: true,
    challenge: null,
    grant: null,
    task,
    capability: watchCapability(task?.mode ?? "alert", task?.correction.actual ?? "unavailable"),
    controls: watchControls(task),
    review: {
      delegationTerms: WATCH_DELEGATION_TERMS,
      correctionTerms: WATCH_CORRECTION_TERMS,
      deploymentRequired: false,
      derivesCorrectionGrant: false,
    },
    failure: null,
  }
}

function delegationViewFailure(code: string, reason: string, parentTaskID: string): WatchDelegationView {
  return {
    ok: false,
    parentTaskID,
    parentSessionID: "",
    grants: [],
    children: [],
    failure: { code, reason },
  }
}

function deniedAuthorityCheck(input: {
  readonly taskID: string
  readonly targetSessionID: string
  readonly taskVersion: number
  readonly generation: number
  readonly parentTaskID: string
  readonly grantID: string | null
  readonly grantVersion: number | null
  readonly reason: string
  readonly checkedAt: number
}): DelegatedAuthorityCheck {
  return {
    required: true,
    allowed: false,
    stopReason: "authority-unknown",
    missingEvidence: input.reason,
    gates: [],
    taskID: input.taskID,
    targetSessionID: input.targetSessionID,
    taskVersion: input.taskVersion,
    generation: input.generation,
    parentTaskID: input.parentTaskID,
    parentVersion: null,
    grantID: input.grantID,
    grantVersion: input.grantVersion,
    scopeSource: "unknown",
    checkedAt: input.checkedAt,
  }
}

export function emptyWatchAlerts(available: boolean, reason: string | null): WatchAlertsView {
  return { items: [], unread: 0, total: 0, active: 0, truncated: false, available, reason }
}

export function mapLedgerFailure(code: WatchLedgerErrorCode, detail: string): WatchFailure {
  const make = (failureCode: WatchFailureCode, reason: string): WatchFailure => ({ code: failureCode, reason, detail })
  switch (code) {
    case "invalid_input":
      return make("E_WATCH_INVALID", `The watch request is invalid: ${detail}`)
    case "session_conflict":
      return make("E_WATCH_SESSION_BUSY", `That session already has a live watched task. Pause and end it before enrolling another. (${detail})`)
    case "request_conflict":
      return make("E_WATCH_REQUEST_CONFLICT", `That request id was already used with different parameters. Use the original request or a new id. (${detail})`)
    case "ledger_missing":
      return make(
        "E_WATCH_UNAVAILABLE",
        `The watch ledger identity exists but its database is missing or empty; it is not recreated. (${detail})`,
      )
    case "unknown_task":
      return make("E_WATCH_NOT_FOUND", `No watched task matches "${detail}".`)
    case "unknown_wait":
      return make("E_WATCH_NOT_FOUND", `No active reported wait matches "${detail}".`)
    case "not_granted":
      return make("E_WATCH_UNSUPPORTED", `No active correction grant matches this task. (${detail})`)
    case "grant_pending":
      return make("E_WATCH_STALE", `A correction grant challenge is already pending; re-read the task. (${detail})`)
    case "grant_expired":
      return make("E_WATCH_STALE", `The correction challenge is expired or already consumed. Prepare a new one. (${detail})`)
    case "grant_active":
      return make("E_WATCH_INVALID_TRANSITION", `An active correction grant already exists; downgrade it first. (${detail})`)
    case "attempt_limit":
      return make("E_WATCH_INVALID_TRANSITION", `The task has spent all three permanent correction attempts. (${detail})`)
    case "pending_attempt":
      return make("E_WATCH_INVALID_TRANSITION", `The task still has an unresolved correction attempt. (${detail})`)
    case "session_unresolved":
      return make("E_WATCH_INVALID_TRANSITION", `An older task for this session still has an unresolved correction attempt. (${detail})`)
    case "claim_taken":
      return make("E_WATCH_STALE", `The one send slot for that reservation is already claimed. (${detail})`)
    case "stale_owner":
      return make("E_WATCH_STALE", `The current activation does not own that task or reservation. (${detail})`)
    case "stale_generation":
      return make("E_WATCH_STALE", `The task or reservation generation changed. (${detail})`)
    case "not_claimable":
      return make("E_WATCH_INVALID_TRANSITION", `The correction attempt cannot take that action now. (${detail})`)
    case "receipt_conflict":
      return make("E_WATCH_REPORT_CONFLICT", `That correction receipt does not match the reservation. (${detail})`)
    case "recovery_evidence_missing":
      return make("E_WATCH_INVALID_TRANSITION", `Recovery evidence is missing or reused. (${detail})`)
    case "unknown_alert":
      return make("E_WATCH_NOT_FOUND", `No persistent alert matches "${detail}".`)
    case "wait_limit":
      return make("E_WATCH_INVALID_TRANSITION", "Too many active reported waits; clear one before adding another.")
    case "caller_mismatch":
      return make("E_WATCH_CALLER_MISMATCH", `This session is not allowed to perform that watch operation. (${detail})`)
    case "stale_version":
      return make("E_WATCH_STALE", `The watch state changed since it was read. Re-read the task and retry. (${detail})`)
    case "report_conflict":
      return make("E_WATCH_REPORT_CONFLICT", `That report id was already used with different evidence. Use a new report id for a new report. (${detail})`)
    case "invalid_transition":
      return make("E_WATCH_INVALID_TRANSITION", `The watched task cannot make that transition: ${detail}`)
    case "ended":
      return make("E_WATCH_ENDED", `The watch has ended; its task state is history, not something to continue. (${detail})`)
    case "conflict":
      return make("E_WATCH_SESSION_BUSY", `A concurrent enrollment or state change won the race; re-read the task. (${detail})`)
    case "lock_timeout":
      return make("E_WATCH_UNAVAILABLE", `The watch ledger is locked by another process; no state was changed. (${detail})`)
    case "state_unknown":
      return make(
        "E_WATCH_UNAVAILABLE",
        `The watch ledger commit completed, but its files could not be secured afterwards (${detail}). The task state may already have changed; re-read the task before retrying. No automatic retry was attempted.`,
      )
    default:
      return make(
        "E_WATCH_UNAVAILABLE",
        `The watch ledger is unavailable (${code}: ${detail}). No watched task was created or changed.`,
      )
  }
}
