/** @jsxImportSource @opentui/solid */

/**
 * `/peers-watch`: the one human entry to the watchdog.
 *
 * Opening the command (or `show`) is one read-only snapshot of this session's
 * task. `enroll` is explicit and alert-only; `pause` and `end` carry the task
 * id and version the reader saw. The panel's `p`/`x` keys use the same RPC
 * calls after their own confirmation. No branch here prompts, generates or
 * interrupts a business session, and no branch reads the roster or another
 * location.
 *
 * A control answer is applied before the follow-up read, so the panel does not
 * briefly show the state the user just changed. A failure is a toast plus a
 * read, never an automatic retry of the write. Alert acknowledgement is the
 * same lifecycle but changes only the read flag; the single non-intrusive
 * reminder is driven by a durable `escalatedAt` fact, never by the event alone.
 */

import { randomUUID } from "node:crypto"
import { createSignal } from "solid-js"

import type { TuiPort } from "../host/tui.ts"
import { readWatchPayload, type WatchPayload } from "../rpc.ts"
import { alertItems } from "./watch-alerts.ts"
import { failureText } from "./feed.ts"
import { WatchDialog } from "./watch-dialog.tsx"
import { WatchDelegationDialog } from "./watch-delegation-dialog.tsx"
import { WatchRecoveryDialog } from "./watch-recovery-dialog.tsx"
import { createGrantFlow } from "./watch-grant-flow.ts"
import { createWatchDelegationFeed } from "./watch-delegation-feed.ts"
import { createDelegationFlow } from "./watch-delegation-flow.ts"
import { createWatchRecoveryFeed } from "./watch-recovery-feed.ts"
import { createRecoveryFlow } from "./watch-recovery-flow.ts"
import type { WatchRecoverySource } from "../host/tui.ts"
import { createWatchFeed } from "./watch-feed.ts"
import type { RecoveryBranch } from "../watch/recovery-contract.ts"
import type { RecoveryIntent } from "../watch/recovery.ts"
import type { WatchMode } from "../domain/watch.ts"

const USAGE =
  "usage: /peers-watch [enroll <goal> | pause <taskID> <version> | end <taskID> <version> | children [childID] [mode] | recovery <ordinary [taskID] | cascade <parentTaskID> | child-rebind <parentTaskID> <childTaskID>>]"

const NO_SESSION = "Peers watch: no session is open here."

export interface OpenRecoveryOptions {
  readonly branch: RecoveryBranch
  readonly taskID?: string
  readonly parentTaskID?: string
  readonly childTaskID?: string
  readonly mode?: WatchMode
  readonly intent?: RecoveryIntent
}

/**
 * Registers the command and returns the disposer that ends the feed's
 * subscription. Tests call this through a fake TuiPort; the plugin's setup
 * calls it with the real one.
 */
export interface WatchCommandOptions {
  /** Local clock for notification freshness only; never used for task decisions. */
  readonly now?: () => number
  /** Polling interval override for controlled tests. */
  readonly refreshMs?: number
  /** Controlled recovery RPC caller override for tests or modular ports. */
  readonly recovery?: WatchRecoverySource
}

export function installWatch(port: TuiPort, options: WatchCommandOptions = {}): () => void {
  const now = options.now ?? (() => Date.now())
  const feed = createWatchFeed(port.watch, options.refreshMs !== undefined ? { refreshMs: options.refreshMs } : {})
  let panelSessionID: string | undefined
  let panelOpen = false
  let disposed = false
  /**
   * Local notice bookkeeping for this panel's lifetime. It is not a claim of
   * cross-reload global dedupe; the durable fact is `escalatedAt` in the alert.
   */
  const seenEscalations = new Set<string>()
  const remindedAlertIDs = new Set<string>()
  /**
   * A failed/unavailable or task-less payload is not a trustworthy alert-list
   * seed. Remain in seeding mode until a successful payload for a task with an
   * available alert list arrives; otherwise a later recovery would look like a
   * new escalation and toast old alerts.
   */
  let notificationSeeding = true
  /** First trusted seed boundary; escalations at or before it are history. */
  let notificationReadyAt: number | undefined

  feed.onSnapshot((payload) => {
    if (disposed) return
    if (notificationSeeding) {
      if (!seedableAlerts(payload)) return
      // Opening/reconnect shows existing unread alerts but never re-toasts them.
      seenEscalations.clear()
      remindedAlertIDs.clear()
      for (const alert of alertItems(payload.alerts)) {
        if (alert.escalatedAt !== null) {
          seenEscalations.add(escalationKey(alert))
          // It already had its one escalation before this panel saw it.
          remindedAlertIDs.add(alert.alertID)
        }
      }
      notificationSeeding = false
      notificationReadyAt = now()
      return
    }
    if (!panelOpen) return
    if (!payload.alerts.available) return
    if (payload.task?.watchState !== "active") return
    for (const alert of alertItems(payload.alerts)) {
      if (
        alert.state !== "unread" ||
        alert.resolvedAt !== null ||
        alert.escalatedAt === null
      ) {
        continue
      }
      const key = escalationKey(alert)
      if (seenEscalations.has(key)) continue
      if (notificationReadyAt === undefined || alert.escalatedAt <= notificationReadyAt) {
        seenEscalations.add(key)
        continue
      }
      if (remindedAlertIDs.has(alert.alertID)) {
        seenEscalations.add(key)
        continue
      }
      seenEscalations.add(key)
      remindedAlertIDs.add(alert.alertID)
      port.toast(`Watch alert: ${alert.summary}`, "warning")
    }
  })
  /**
   * Changes whenever the visible panel changes or the plugin unloads. A reply
   * is only allowed to touch the panel epoch it was requested from.
   */
  let lifecycleEpoch = 0
  const grant = createGrantFlow({
    port,
    feed,
    isDisposed: () => disposed,
    panel: () => ({ sessionID: panelSessionID, open: panelOpen }),
    epoch: () => lifecycleEpoch,
  })

  const delegationFeed = createWatchDelegationFeed(
    port.watchDelegation,
    options.refreshMs !== undefined ? { refreshMs: options.refreshMs } : {},
  )
  let delegationPanelOpen = false
  let delegationParentTaskID: string | undefined
  const [delegationParentVersion, setDelegationParentVersion] = createSignal<number | undefined>()
  const [delegationParentPolicy, setDelegationParentPolicy] = createSignal<
    NonNullable<NonNullable<WatchPayload["task"]>["correction"]["policy"]> | undefined
  >()

  feed.onSnapshot((payload) => {
    if (disposed) return
    if (delegationParentTaskID !== undefined) {
      if (
        payload.task === null ||
        payload.task.taskID !== delegationParentTaskID ||
        payload.task.initiatorSessionID !== panelSessionID ||
        payload.task.targetSessionID !== panelSessionID
      ) {
        setDelegationParentVersion(undefined)
        setDelegationParentPolicy(undefined)
        delegation.cancel()
      } else {
        setDelegationParentPolicy(payload.task.correction.policy)
        const currentV = delegationParentVersion()
        if (currentV === undefined || payload.task.version !== currentV) {
          setDelegationParentVersion(payload.task.version)
          if (currentV !== undefined) {
            delegation.cancel()
          }
        }
      }
    }
    if (recoveryPanelOpen) {
      if (recoveryBranch() === "ordinary" && recoveryTaskID !== undefined) {
        if (payload.task === null || payload.task.taskID !== recoveryTaskID) {
          setRecoveryTaskVersion(undefined)
          recovery.cancel()
        } else {
          const currentV = recoveryTaskVersion()
          if (currentV === undefined || payload.task.version !== currentV) {
            setRecoveryTaskVersion(payload.task.version)
            if (currentV !== undefined) {
              recovery.cancel()
            }
          }
        }
      } else if (recoveryParentTaskID !== undefined) {
        if (payload.task !== null && payload.task.taskID === recoveryParentTaskID) {
          const currentPV = recoveryParentVersion()
          if (currentPV === undefined || payload.task.version !== currentPV) {
            setRecoveryParentVersion(payload.task.version)
            if (currentPV !== undefined) {
              recovery.cancel()
            }
          }
        }
      }
    }
  })

  const delegation = createDelegationFlow({
    port,
    feed: delegationFeed,
    isDisposed: () => disposed,
    panel: () => ({
      sessionID: panelSessionID,
      parentTaskID: delegationParentTaskID,
      expectedVersion: delegationParentVersion(),
      open: delegationPanelOpen,
    }),
    epoch: () => lifecycleEpoch,
  })

  const recoverySource = options.recovery ?? port.watchRecovery
  const recoveryFeed = createWatchRecoveryFeed(recoverySource, {
    refreshMs: options.refreshMs,
    onChange: (listener) => port.watch.onChange(listener),
    onInvalidate: () => {
      recovery.cancel()
    },
  })
  let recoveryPanelOpen = false
  let recoveryTaskID: string | undefined
  let recoveryParentTaskID: string | undefined
  let recoveryChildTaskID: string | undefined
  const [recoveryBranch, setRecoveryBranch] = createSignal<RecoveryBranch>("ordinary")
  const [recoveryMode, setRecoveryMode] = createSignal<WatchMode>("alert")
  const [recoveryIntent, setRecoveryIntent] = createSignal<RecoveryIntent>("transfer-only")
  const [recoveryTaskVersion, setRecoveryTaskVersion] = createSignal<number | undefined>()
  const [recoveryParentVersion, setRecoveryParentVersion] = createSignal<number | undefined>()

  const recovery = createRecoveryFlow({
    port,
    recoverySource,
    feed: recoveryFeed,
    isDisposed: () => disposed,
    panel: () => {
      const s = recoveryFeed.state()
      const review = s.kind === "payload" ? s.payload.review : null
      const currentBranch = recoveryBranch()
      const matchesBranch = review !== null && review.branch === currentBranch

      let expectedVersion = recoveryTaskVersion()
      let expectedParentVersion = recoveryParentVersion()
      let taskID = recoveryTaskID
      let parentTaskID = recoveryParentTaskID
      let childTaskID = recoveryChildTaskID

      if (matchesBranch && review !== null) {
        expectedVersion = review.expectedTaskVersion
        expectedParentVersion =
          currentBranch === "child-rebind"
            ? (review.expectedParentVersion ?? undefined)
            : undefined // Contract strictly forbids expectedParentVersion on ordinary and cascade!
        if (currentBranch === "ordinary") {
          parentTaskID = undefined
          childTaskID = undefined
        } else if (currentBranch === "parent-cascade") {
          parentTaskID = review.parentTaskID ?? parentTaskID
          taskID = undefined
          childTaskID = undefined
        } else if (currentBranch === "child-rebind") {
          parentTaskID = review.parentTaskID ?? parentTaskID
          childTaskID = review.childTaskID ?? childTaskID
          taskID = undefined
        }
      }

      return {
        sessionID: panelSessionID,
        branch: currentBranch,
        taskID,
        parentTaskID,
        childTaskID,
        expectedVersion,
        expectedParentVersion,
        mode: recoveryMode(),
        intent: recoveryIntent(),
        open: recoveryPanelOpen,
        review,
      }
    },
    epoch: () => lifecycleEpoch,
    now,
  })

  const openDelegation = async (
    initialTargetSessionID?: string,
    initialMode?: "alert" | "limited-correction",
  ): Promise<void> => {
    if (disposed) return
    const startedEpoch = lifecycleEpoch
    const { sessionID } = port.currentSession()
    if (sessionID === undefined) {
      port.toast(NO_SESSION, "warning")
      return
    }
    let state = feed.state()
    const matchesSession =
      state.kind === "payload" &&
      state.payload.task !== null &&
      state.payload.task.initiatorSessionID === sessionID &&
      state.payload.task.targetSessionID === sessionID
    if (!matchesSession) {
      try {
        const answer = await port.watch.read({ sessionID })
        if (
          disposed ||
          lifecycleEpoch !== startedEpoch ||
          port.currentSession().sessionID !== sessionID
        ) {
          return
        }
        const payload = readWatchPayload(answer)
        if (
          payload !== undefined &&
          payload.task !== null &&
          payload.task.initiatorSessionID === sessionID &&
          payload.task.targetSessionID === sessionID
        ) {
          feed.apply(payload)
          state = { kind: "payload", payload }
        }
      } catch {
        // handled below
      }
    }
    if (
      disposed ||
      lifecycleEpoch !== startedEpoch ||
      port.currentSession().sessionID !== sessionID
    ) {
      return
    }
    const task = state.kind === "payload" ? state.payload.task : null
    if (task === null) {
      port.toast("No enrolled parent task for this session.", "warning")
      return
    }
    const openedEpoch = ++lifecycleEpoch
    panelSessionID = sessionID
    delegationParentTaskID = task.taskID
    setDelegationParentVersion(task.version)
    setDelegationParentPolicy(task.correction.policy)
    panelOpen = false
    grant.clear()
    delegationPanelOpen = true
    delegation.clear()

    // Retain parent feed as notification-free context refresh source while child dialog is open
    feed.open(sessionID)
    delegationFeed.open(sessionID, task.taskID)

    port.dialog.show(
      () => (
        <WatchDelegationDialog
          state={delegationFeed.state}
          sessionID={sessionID}
          parentTaskID={task.taskID}
          parentVersion={() => delegationParentVersion()}
          parentPolicy={() => delegationParentPolicy()}
          palette={port.palette}
          initialTargetSessionID={initialTargetSessionID}
          initialMode={initialMode}
          onPrepare={async (target, mode) => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return undefined
            if (port.currentSession().sessionID !== sessionID) return undefined
            // Fresh watch read before prepare to guarantee freshest parent version without waiting 60s
            try {
              const answer = await port.watch.read({ sessionID })
              if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return undefined
              if (port.currentSession().sessionID !== sessionID) return undefined
              const freshPayload = readWatchPayload(answer)
              if (
                freshPayload === undefined ||
                freshPayload.task === null ||
                freshPayload.failure !== null ||
                !freshPayload.ledger.available ||
                freshPayload.task.watchState !== "active" ||
                freshPayload.task.initiatorSessionID !== sessionID ||
                freshPayload.task.targetSessionID !== sessionID
              ) {
                setDelegationParentVersion(undefined)
                delegation.cancel()
                port.toast("Parent task is not active; delegation operations are unavailable.", "warning")
                return undefined
              }
              feed.apply(freshPayload)
              setDelegationParentVersion(freshPayload.task.version)
              setDelegationParentPolicy(freshPayload.task.correction.policy)
            } catch {
              setDelegationParentVersion(undefined)
              delegation.cancel()
              port.toast("Could not read the fresh parent task: request failed.", "error")
              return undefined
            }
            return delegation.prepare(target, mode)
          }}
          onConfirm={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            if (port.currentSession().sessionID !== sessionID) return
            await delegation.confirm()
          }}
          onRevoke={async (target) => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            if (port.currentSession().sessionID !== sessionID) return
            // Fresh watch read before revoke to guarantee freshest parent version
            try {
              const answer = await port.watch.read({ sessionID })
              if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
              if (port.currentSession().sessionID !== sessionID) return
              const freshPayload = readWatchPayload(answer)
              if (
                freshPayload === undefined ||
                freshPayload.task === null ||
                freshPayload.failure !== null ||
                !freshPayload.ledger.available ||
                freshPayload.task.watchState !== "active" ||
                freshPayload.task.initiatorSessionID !== sessionID ||
                freshPayload.task.targetSessionID !== sessionID
              ) {
                setDelegationParentVersion(undefined)
                delegation.cancel()
                port.toast("Parent task is not active; delegation operations are unavailable.", "warning")
                return
              }
              feed.apply(freshPayload)
              setDelegationParentVersion(freshPayload.task.version)
              setDelegationParentPolicy(freshPayload.task.correction.policy)
            } catch {
              setDelegationParentVersion(undefined)
              delegation.cancel()
              port.toast("Could not read the fresh parent task: request failed.", "error")
              return
            }
            await delegation.revoke(target)
          }}
          onCancel={() => delegation.cancel()}
          onClose={() => {
            if (disposed || openedEpoch !== lifecycleEpoch) return
            if (port.currentSession().sessionID !== sessionID) return
            delegationPanelOpen = false
            delegationFeed.close()
            delegation.clear()
            open(sessionID)
          }}
        />
      ),
      () => {
        if (disposed || openedEpoch !== lifecycleEpoch) return
        delegationPanelOpen = false
        delegationParentTaskID = undefined
        setDelegationParentVersion(undefined)
        setDelegationParentPolicy(undefined)
        delegation.clear()
        lifecycleEpoch += 1
        delegationFeed.close()
        feed.close()
      },
    )
    port.dialog.set({ size: "xlarge", centered: true })
  }

  const openRecovery = async (
    optionsOrBranch: RecoveryBranch | OpenRecoveryOptions = "ordinary",
    initialTaskID?: string,
  ): Promise<void> => {
    if (disposed) return
    const startedEpoch = lifecycleEpoch
    const { sessionID } = port.currentSession()
    if (sessionID === undefined) {
      port.toast(NO_SESSION, "warning")
      return
    }

    const options: OpenRecoveryOptions =
      typeof optionsOrBranch === "string"
        ? { branch: optionsOrBranch, taskID: initialTaskID }
        : optionsOrBranch

    const initialBranch = options.branch

    let state = feed.state()
    const matchesSession =
      state.kind === "payload" &&
      state.payload.task !== null &&
      state.payload.task.targetSessionID === sessionID
    if (!matchesSession) {
      try {
        const answer = await port.watch.read({ sessionID })
        if (
          disposed ||
          lifecycleEpoch !== startedEpoch ||
          port.currentSession().sessionID !== sessionID
        ) {
          return
        }
        const payload = readWatchPayload(answer)
        if (
          payload !== undefined &&
          payload.task !== null &&
          payload.task.targetSessionID === sessionID
        ) {
          feed.apply(payload)
          state = { kind: "payload", payload }
        }
      } catch {
        // handled below
      }
    }
    if (
      disposed ||
      lifecycleEpoch !== startedEpoch ||
      port.currentSession().sessionID !== sessionID
    ) {
      return
    }
    const task = state.kind === "payload" ? state.payload.task : null

    let targetTaskID: string | undefined
    let parentTaskID: string | undefined
    let childTaskID: string | undefined

    if (initialBranch === "ordinary") {
      targetTaskID = options.taskID ?? task?.taskID
      if (!targetTaskID) {
        port.toast("No watched task found for ordinary recovery.", "warning")
        return
      }
    } else if (initialBranch === "parent-cascade") {
      parentTaskID = options.parentTaskID ?? task?.taskID
      if (!parentTaskID) {
        port.toast("No parent task found for cascade recovery.", "warning")
        return
      }
    } else if (initialBranch === "child-rebind") {
      parentTaskID = options.parentTaskID ?? task?.taskID
      childTaskID = options.childTaskID
      if (!parentTaskID || !childTaskID) {
        port.toast("Child rebind requires parentTaskID and childTaskID.", "warning")
        return
      }
    }

    const openedEpoch = ++lifecycleEpoch
    panelSessionID = sessionID
    recoveryPanelOpen = true
    recoveryTaskID = targetTaskID
    recoveryParentTaskID = parentTaskID
    recoveryChildTaskID = childTaskID
    setRecoveryBranch(initialBranch)
    setRecoveryMode(options.mode ?? "alert")
    setRecoveryIntent(options.intent ?? "transfer-only")

    if (initialBranch === "ordinary" && task && task.taskID === targetTaskID) {
      setRecoveryTaskVersion(task.version)
      setRecoveryParentVersion(undefined)
    } else if (initialBranch === "parent-cascade" && task && task.taskID === parentTaskID) {
      setRecoveryTaskVersion(task.version)
      setRecoveryParentVersion(undefined)
    } else if (initialBranch === "child-rebind") {
      setRecoveryParentVersion(task && task.taskID === parentTaskID ? task.version : undefined)
      setRecoveryTaskVersion(undefined)
    } else {
      setRecoveryTaskVersion(undefined)
      setRecoveryParentVersion(undefined)
    }

    panelOpen = false
    delegationPanelOpen = false
    grant.clear()
    delegation.clear()
    recovery.clear()

    feed.open(sessionID)
    recoveryFeed.open({
      sessionID,
      branch: initialBranch,
      ...(initialBranch === "ordinary" ? { taskID: targetTaskID } : {}),
      ...(initialBranch === "parent-cascade" ? { parentTaskID } : {}),
      ...(initialBranch === "child-rebind" ? { parentTaskID, childTaskID } : {}),
      mode: recoveryMode(),
      intent: recoveryIntent(),
      ...(recoveryMode() === "limited-correction" ? { deployment: "single-host-same-location" } : {}),
    })

    port.dialog.show(
      () => (
        <WatchRecoveryDialog
          state={recoveryFeed.state}
          sessionID={sessionID}
          taskID={recoveryTaskID}
          parentTaskID={recoveryParentTaskID}
          childTaskID={recoveryChildTaskID}
          taskVersion={() => {
            const s = recoveryFeed.state()
            const rev = s.kind === "payload" ? s.payload.review : null
            return rev?.expectedTaskVersion ?? recoveryTaskVersion()
          }}
          parentVersion={() => {
            const s = recoveryFeed.state()
            const rev = s.kind === "payload" ? s.payload.review : null
            return rev?.expectedParentVersion ?? recoveryParentVersion()
          }}
          feedRevision={() => recoveryFeed.revision()}
          initialBranch={initialBranch}
          initialMode={recoveryMode()}
          initialIntent={recoveryIntent()}
          palette={port.palette}
          onPrepare={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return undefined
            if (port.currentSession().sessionID !== sessionID) return undefined
            return recovery.prepare()
          }}
          onConfirm={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            if (port.currentSession().sessionID !== sessionID) return
            await recovery.confirm()
          }}
          onCancel={() => recovery.cancel()}
          onClose={() => {
            if (disposed || openedEpoch !== lifecycleEpoch) return
            if (port.currentSession().sessionID !== sessionID) return
            recoveryPanelOpen = false
            recoveryFeed.close()
            recovery.clear()
            open(sessionID)
          }}
          onBranchChange={(b) => {
            setRecoveryBranch(b)
            if (b === "ordinary") {
              recoveryTaskID = recoveryTaskID ?? task?.taskID
              recoveryParentTaskID = undefined
              recoveryChildTaskID = undefined
            } else if (b === "parent-cascade") {
              recoveryParentTaskID = recoveryParentTaskID ?? recoveryTaskID ?? task?.taskID
              recoveryTaskID = undefined
              recoveryChildTaskID = undefined
            } else if (b === "child-rebind") {
              recoveryParentTaskID = recoveryParentTaskID ?? task?.taskID
              recoveryTaskID = undefined
            }
            recovery.cancel()
            recoveryFeed.open({
              sessionID,
              branch: b,
              ...(b === "ordinary" ? { taskID: recoveryTaskID } : {}),
              ...(b === "parent-cascade" ? { parentTaskID: recoveryParentTaskID } : {}),
              ...(b === "child-rebind"
                ? { parentTaskID: recoveryParentTaskID, childTaskID: recoveryChildTaskID }
                : {}),
              mode: recoveryMode(),
              intent: recoveryIntent(),
              ...(recoveryMode() === "limited-correction" ? { deployment: "single-host-same-location" } : {}),
            })
          }}
          onModeChange={(m) => {
            setRecoveryMode(m)
            recovery.cancel()
            recoveryFeed.open({
              sessionID,
              branch: recoveryBranch(),
              ...(recoveryBranch() === "ordinary" ? { taskID: recoveryTaskID } : {}),
              ...(recoveryBranch() === "parent-cascade" ? { parentTaskID: recoveryParentTaskID } : {}),
              ...(recoveryBranch() === "child-rebind"
                ? { parentTaskID: recoveryParentTaskID, childTaskID: recoveryChildTaskID }
                : {}),
              mode: m,
              intent: recoveryIntent(),
              ...(m === "limited-correction" ? { deployment: "single-host-same-location" } : {}),
            })
          }}
          onIntentChange={(i) => {
            setRecoveryIntent(i)
            recovery.cancel()
            recoveryFeed.open({
              sessionID,
              branch: recoveryBranch(),
              ...(recoveryBranch() === "ordinary" ? { taskID: recoveryTaskID } : {}),
              ...(recoveryBranch() === "parent-cascade" ? { parentTaskID: recoveryParentTaskID } : {}),
              ...(recoveryBranch() === "child-rebind"
                ? { parentTaskID: recoveryParentTaskID, childTaskID: recoveryChildTaskID }
                : {}),
              mode: recoveryMode(),
              intent: i,
              ...(recoveryMode() === "limited-correction" ? { deployment: "single-host-same-location" } : {}),
            })
          }}
        />
      ),
      () => {
        if (disposed || openedEpoch !== lifecycleEpoch) return
        recoveryPanelOpen = false
        recoveryTaskID = undefined
        recoveryParentTaskID = undefined
        recoveryChildTaskID = undefined
        setRecoveryTaskVersion(undefined)
        setRecoveryParentVersion(undefined)
        recovery.clear()
        lifecycleEpoch += 1
        recoveryFeed.close()
        feed.close()
      },
    )
    port.dialog.set({ size: "xlarge", centered: true })
  }

  const open = (sessionID: string): void => {
    if (disposed) return
    const openedEpoch = ++lifecycleEpoch
    panelSessionID = sessionID
    panelOpen = true
    delegationPanelOpen = false
    recoveryPanelOpen = false
    delegationParentTaskID = undefined
    recoveryTaskID = undefined
    setDelegationParentVersion(undefined)
    setDelegationParentPolicy(undefined)
    setRecoveryTaskVersion(undefined)
    grant.clear()
    delegation.clear()
    recovery.clear()
    delegationFeed.close()
    recoveryFeed.close()
    notificationSeeding = true
    notificationReadyAt = undefined
    seenEscalations.clear()
    remindedAlertIDs.clear()
    feed.open(sessionID)
    port.dialog.show(
      () => (
        <WatchDialog
          state={feed.state}
          sessionID={sessionID}
          palette={port.palette}
          onPause={async (taskID, version) => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            await control("pause", taskID, version, true)
          }}
          onEnd={async (taskID, version) => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            await control("end", taskID, version, true)
          }}
          onAck={async (alertID) => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            await acknowledge(alertID)
          }}
          onGrantPrepare={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return undefined
            return grant.prepare()
          }}
          onGrantConfirm={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            await grant.confirm()
          }}
          onGrantCancel={() => grant.cancel()}
          onDowngrade={async () => {
            if (disposed || openedEpoch !== lifecycleEpoch || panelSessionID !== sessionID) return
            await grant.downgrade()
          }}
          onDelegation={() => openDelegation()}
          onRecovery={(taskID) => openRecovery("ordinary", taskID)}
        />
      ),
      // A close from an older panel must not act for the one on screen now.
      () => {
        if (disposed || openedEpoch !== lifecycleEpoch) return
        panelOpen = false
        panelSessionID = undefined
        grant.clear()
        lifecycleEpoch += 1
        feed.close()
      },
    )
    port.dialog.set({ size: "xlarge", centered: true })
  }

  const openCurrent = (): void => {
    if (disposed) return
    const { sessionID } = port.currentSession()
    if (sessionID === undefined) {
      port.toast(NO_SESSION, "warning")
      return
    }
    open(sessionID)
  }

  const enroll = async (goal: string): Promise<void> => {
    if (disposed) return
    const startedEpoch = lifecycleEpoch
    const stillCurrent = () => !disposed && lifecycleEpoch === startedEpoch
    const { sessionID } = port.currentSession()
    if (sessionID === undefined) {
      port.toast(NO_SESSION, "warning")
      return
    }
    const requestId = `ui-${randomUUID()}`
    let answer: unknown
    try {
      answer = await port.watch.call({
        operation: "enroll",
        sessionID,
        requestId,
        goal,
        targetSessionID: sessionID,
        mode: "alert",
      })
    } catch (error) {
      if (!stillCurrent()) return
      port.toast(`Could not enroll the watch: ${failureText(error)}`, "error")
      open(sessionID)
      return
    }
    if (!stillCurrent()) return
    const payload = readWatchPayload(answer)
    if (payload === undefined) {
      port.toast(
        "Could not enroll the watch: the answer was not a watch state this view understands.",
        "error",
      )
      open(sessionID)
      return
    }
    if (payload.failure !== null) {
      port.toast(`Could not enroll the watch: ${payload.failure.reason}`, "error")
      open(sessionID)
      return
    }
    open(sessionID)
    port.toast("Watch enrolled. No prompt was sent.", "success")
  }

  const acknowledge = async (alertID: string): Promise<void> => {
    if (disposed || !panelOpen || panelSessionID === undefined) return
    const startedEpoch = lifecycleEpoch
    const sessionID = panelSessionID
    const stillCurrent = () =>
      !disposed &&
      lifecycleEpoch === startedEpoch &&
      panelOpen &&
      panelSessionID === sessionID

    const state = feed.state()
    if (state.kind !== "payload" || state.payload.task === null) return
    if (!state.payload.alerts.available) return
    const allowed = state.payload.controls.acknowledge
    if (!allowed.enabled) {
      port.toast(allowed.reason ?? "Acknowledgement is unavailable.", "warning")
      return
    }
    const alert = alertItems(state.payload.alerts).find((item) => item.alertID === alertID)
    if (alert === undefined) {
      port.toast("That alert is no longer in the current snapshot.", "warning")
      feed.refresh()
      return
    }
    if (alert.state !== "unread") return

    let answer: unknown
    try {
      answer = await port.watch.call({ operation: "ack", sessionID, alertID })
    } catch (error) {
      if (!stillCurrent()) return
      port.toast(`Could not mark the alert read: ${failureText(error)}`, "error")
      feed.refresh()
      return
    }
    if (!stillCurrent()) return
    const payload = readWatchPayload(answer)
    if (payload === undefined) {
      port.toast(
        "Could not mark the alert read: the answer was not a watch state this view understands.",
        "error",
      )
      feed.refresh()
      return
    }
    if (payload.failure !== null) {
      port.toast(
        `Could not mark the alert read: ${payload.failure.code}: ${payload.failure.reason}`,
        "error",
      )
      feed.refresh()
      return
    }
    feed.apply(payload)
    feed.refresh()
    port.toast("Alert marked read. This does not resume, retry or reset the watch.", "success")
  }

  const control = async (
    operation: "pause" | "end",
    taskID: string,
    expectedVersion: number,
    fromPanel: boolean,
  ): Promise<void> => {
    if (disposed) return
    const startedEpoch = lifecycleEpoch
    const sessionID = fromPanel ? panelSessionID : port.currentSession().sessionID
    if (sessionID === undefined) {
      port.toast(NO_SESSION, "warning")
      return
    }
    const stillCurrent = () =>
      !disposed &&
      lifecycleEpoch === startedEpoch &&
      (!fromPanel || (panelOpen && panelSessionID === sessionID))

    if (fromPanel) {
      const state = feed.state()
      if (state.kind !== "payload" || state.payload.task === null) return
      const current = state.payload.task
      const allowed = state.payload.controls[operation]
      if (!allowed.enabled) {
        const verb = operation === "pause" ? "paused" : "ended"
        port.toast(allowed.reason ?? `The watch cannot be ${verb}.`, "warning")
        feed.refresh()
        return
      }
      if (current.taskID !== taskID || current.version !== expectedVersion) {
        port.toast(
          "The watch changed since it was read. The panel now shows the current state.",
          "warning",
        )
        feed.refresh()
        return
      }
    }

    let answer: unknown
    try {
      answer = await port.watch.call({ operation, sessionID, taskID, expectedVersion })
    } catch (error) {
      if (!stillCurrent()) return
      port.toast(`Could not ${operation} the watch: ${failureText(error)}`, "error")
      if (fromPanel) feed.refresh()
      else open(sessionID)
      return
    }
    if (!stillCurrent()) return
    const payload = readWatchPayload(answer)
    if (payload === undefined) {
      port.toast(
        `Could not ${operation} the watch: the answer was not a watch state this view understands.`,
        "error",
      )
      if (fromPanel) feed.refresh()
      else open(sessionID)
      return
    }
    if (payload.failure !== null) {
      port.toast(
        `Could not ${operation} the watch: ${payload.failure.code}: ${payload.failure.reason}`,
        "error",
      )
      if (fromPanel) feed.refresh()
      else open(sessionID)
      return
    }

    if (fromPanel) {
      // The response is the state the plugin just committed; show it before
      // the read that may still have been in flight when it arrived.
      feed.apply(payload)
      feed.refresh()
    } else {
      open(sessionID)
    }
    port.toast(successText(operation, payload.task), "success")
  }

  port.command({
    id: "session-peers.watch",
    title: "Session watch",
    group: "Session",
    slash: "peers-watch",
    arguments: true,
    run: (input) => {
      if (disposed) return
      const text = input?.trim() ?? ""
      if (text === "" || text === "show") {
        openCurrent()
        return
      }
      const words = text.split(/\s+/).filter((word) => word.length > 0)
      const [operation, ...rest] = words
      switch (operation) {
        case "enroll": {
          const goal = rest.join(" ").trim()
          if (goal.length === 0) {
            port.toast(USAGE, "warning")
            return
          }
          void enroll(goal)
          return
        }
        case "pause":
        case "end": {
          const taskID = rest[0]
          const version = rest[1] === undefined ? Number.NaN : Number.parseInt(rest[1], 10)
          if (taskID === undefined || !Number.isSafeInteger(version) || version < 1) {
            port.toast(USAGE, "warning")
            return
          }
          void control(operation, taskID, version, false)
          return
        }
        case "children": {
          const childID = rest[0]
          const modeRaw = rest[1]
          const mode =
            modeRaw === "limited-correction" || modeRaw === "limited"
              ? "limited-correction"
              : modeRaw === "alert"
                ? "alert"
                : undefined
          openDelegation(childID, mode)
          return
        }
        case "delegate":
          port.toast(
            "Use /peers-watch children to review or grant direct-child delegation, or peers delegate to delegate work.",
            "info",
          )
          return
        case "grant":
          port.toast(
            "Open /peers-watch, then c: correction and g: review grant; this command cannot grant.",
            "warning",
          )
          return
        case "correct":
        case "receipt":
          port.toast(
            "Only the automatic executor can send a correction; only the target model tool can submit a receipt. This panel cannot do either.",
            "warning",
          )
          return
        case "transfer":
          openRecovery({ branch: "ordinary" })
          return
        case "recovery": {
          const branchRaw = rest[0]?.trim()
          if (!branchRaw) {
            const s = feed.state()
            const task = s.kind === "payload" ? s.payload.task : null
            if (task === null) {
              port.toast(USAGE, "warning")
              return
            }
            openRecovery({ branch: "ordinary", taskID: task.taskID })
            return
          }
          if (branchRaw === "ordinary") {
            const taskID = rest[1]?.trim()
            openRecovery({ branch: "ordinary", taskID })
            return
          }
          if (branchRaw === "parent-cascade" || branchRaw === "cascade") {
            const parentTaskID = rest[1]?.trim()
            openRecovery({ branch: "parent-cascade", parentTaskID })
            return
          }
          if (branchRaw === "child-rebind" || branchRaw === "rebind") {
            const parentTaskID = rest[1]?.trim()
            const childTaskID = rest[2]?.trim()
            if (!parentTaskID || !childTaskID) {
              port.toast("usage: /peers-watch recovery child-rebind <parentTaskID> <childTaskID>", "warning")
              return
            }
            openRecovery({ branch: "child-rebind", parentTaskID, childTaskID })
            return
          }
          port.toast(
            `Unknown recovery branch "${branchRaw}". Valid branches: ordinary, cascade, child-rebind.`,
            "warning",
          )
          return
        }
        case "resume":
          port.toast("Resume is unavailable in this build.", "warning")
          return
        default:
          port.toast(USAGE, "warning")
      }
    },
  })

  return () => {
    if (disposed) return
    disposed = true
    panelOpen = false
    delegationPanelOpen = false
    recoveryPanelOpen = false
    panelSessionID = undefined
    delegationParentTaskID = undefined
    recoveryTaskID = undefined
    setDelegationParentVersion(undefined)
    setDelegationParentPolicy(undefined)
    setRecoveryTaskVersion(undefined)
    grant.clear()
    delegation.clear()
    recovery.clear()
    lifecycleEpoch += 1
    feed.dispose()
    delegationFeed.dispose()
    recoveryFeed.dispose()
  }
}

function successText(operation: "pause" | "end", task: WatchPayload["task"]): string {
  if (operation === "pause") return "Watch paused. The session keeps running."
  if (task?.taskState === "completed") return "Watch ended. The task remains completed."
  return "Watch ended. This is not a business success."
}

function seedableAlerts(payload: WatchPayload): boolean {
  return (
    payload.failure === null &&
    payload.ledger.available &&
    payload.task !== null &&
    payload.alerts.available
  )
}

function escalationKey(alert: { readonly alertID: string; readonly escalatedAt: number | null }): string {
  return `${alert.alertID}:${alert.escalatedAt ?? "none"}`
}
