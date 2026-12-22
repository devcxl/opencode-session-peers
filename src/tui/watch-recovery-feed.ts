/**
 * The feed providing the read-only recovery status view.
 *
 * It polls the recovery view snapshot while the recovery panel is open,
 * and pauses when closed. An epoch stamp ensures out-of-order responses do not
 * overwrite newer states. Opening or reading does not prompt, wake, generate or
 * correct any session.
 */

import { createSignal } from "solid-js"

import type { WatchMode } from "../domain/watch.ts"
import {
  readWatchRecoveryPayload,
  type RecoveryBranch,
  type WatchRecoveryPayload,
} from "../watch/recovery-contract.ts"
import type { RecoveryIntent } from "../watch/recovery.ts"
import type { RecoveryPaneState } from "./watch-recovery.ts"

const REFRESH_MS = 60_000

export interface WatchRecoveryFeedRequest {
  readonly sessionID: string
  readonly branch?: RecoveryBranch
  readonly taskID?: string
  readonly parentTaskID?: string
  readonly childTaskID?: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
}

export interface WatchRecoveryFeedSource {
  call(request: {
    readonly operation: "view"
    readonly sessionID: string
    readonly branch?: RecoveryBranch
    readonly taskID?: string
    readonly parentTaskID?: string
    readonly childTaskID?: string
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly deployment?: "single-host-same-location"
  }): Promise<unknown>
}

export interface WatchRecoveryFeed {
  readonly state: () => RecoveryPaneState
  readonly revision: () => number
  open(request: WatchRecoveryFeedRequest): void
  refresh(): void
  apply(payload: WatchRecoveryPayload): void
  close(): void
  dispose(): void
}

export interface WatchRecoveryFeedOptions {
  readonly refreshMs?: number
  readonly onChange?: (listener: () => void) => () => void
  readonly onInvalidate?: () => void
}

export function createWatchRecoveryFeed(
  source: WatchRecoveryFeedSource | undefined,
  options: WatchRecoveryFeedOptions = {},
): WatchRecoveryFeed {
  const refreshMs = options.refreshMs ?? REFRESH_MS
  const [state, setState] = createSignal<RecoveryPaneState>({ kind: "loading" })
  const [revision, setRevision] = createSignal(0)

  let currentRequest: WatchRecoveryFeedRequest | undefined
  let opened = false
  let disposed = false
  let stale = false
  let epoch = 0
  let inFlightEpoch: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribeChange: (() => void) | undefined

  const read = (): void => {
    if (disposed || !opened || currentRequest === undefined) return
    if (source === undefined) {
      options.onInvalidate?.()
      setRevision((r) => r + 1)
      setState({
        kind: "failed",
        reason: "Recovery view is unavailable in this host/build.",
      })
      return
    }
    if (inFlightEpoch === epoch) {
      stale = true
      return
    }
    const requestEpoch = epoch
    const req = currentRequest
    inFlightEpoch = requestEpoch

    void source
      .call({
        operation: "view",
        sessionID: req.sessionID,
        ...(req.branch !== undefined ? { branch: req.branch } : {}),
        ...(req.taskID !== undefined ? { taskID: req.taskID } : {}),
        ...(req.parentTaskID !== undefined ? { parentTaskID: req.parentTaskID } : {}),
        ...(req.childTaskID !== undefined ? { childTaskID: req.childTaskID } : {}),
        mode: req.mode,
        intent: req.intent,
        ...(req.deployment !== undefined ? { deployment: req.deployment } : {}),
      })
      .then((answer) => {
        if (disposed || !opened || requestEpoch !== epoch) return
        const payload = readWatchRecoveryPayload(answer)
        if (payload === undefined) {
          options.onInvalidate?.()
          setRevision((r) => r + 1)
          setState({
            kind: "failed",
            reason: "The recovery view response was not understood.",
          })
          return
        }
        options.onInvalidate?.()
        setRevision((r) => r + 1)
        setState({ kind: "payload", payload })
      })
      .catch(() => {
        if (disposed || !opened || requestEpoch !== epoch) return
        options.onInvalidate?.()
        setRevision((r) => r + 1)
        setState({ kind: "failed", reason: "Could not read the recovery view." })
      })
      .finally(() => {
        if (inFlightEpoch === requestEpoch) inFlightEpoch = undefined
        if (!disposed && opened && requestEpoch === epoch && stale) {
          stale = false
          read()
        }
      })
  }

  const isSameRequest = (a?: WatchRecoveryFeedRequest, b?: WatchRecoveryFeedRequest): boolean => {
    if (!a || !b) return false
    return (
      a.sessionID === b.sessionID &&
      a.branch === b.branch &&
      a.taskID === b.taskID &&
      a.parentTaskID === b.parentTaskID &&
      a.childTaskID === b.childTaskID &&
      a.mode === b.mode &&
      a.intent === b.intent &&
      a.deployment === b.deployment
    )
  }

  const open = (request: WatchRecoveryFeedRequest): void => {
    if (disposed) return
    const same = opened && isSameRequest(currentRequest, request)
    currentRequest = request
    opened = true
    if (!same) {
      epoch += 1
      options.onInvalidate?.()
      setRevision((r) => r + 1)
      setState({ kind: "loading" })
    }
    if (options.onChange !== undefined && unsubscribeChange === undefined) {
      unsubscribeChange = options.onChange(() => {
        refresh()
      })
    }
    if (timer === undefined) timer = setInterval(read, refreshMs)
    read()
  }

  const refresh = (): void => {
    if (disposed || !opened) return
    epoch += 1
    options.onInvalidate?.()
    setRevision((r) => r + 1)
    setState({ kind: "loading" })
    read()
  }

  const apply = (payload: WatchRecoveryPayload): void => {
    if (disposed) return
    epoch += 1
    options.onInvalidate?.()
    setRevision((r) => r + 1)
    setState({ kind: "payload", payload })
  }

  const close = (): void => {
    opened = false
    epoch += 1
    options.onInvalidate?.()
    setRevision((r) => r + 1)
    if (unsubscribeChange !== undefined) {
      unsubscribeChange()
      unsubscribeChange = undefined
    }
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    inFlightEpoch = undefined
    stale = false
  }

  const dispose = (): void => {
    disposed = true
    close()
  }

  return {
    state,
    revision,
    open,
    refresh,
    apply,
    close,
    dispose,
  }
}
