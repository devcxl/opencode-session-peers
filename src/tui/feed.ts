/**
 * What the dialog reads: one snapshot on open, plugin events on top, and a slow
 * refresh floor underneath. The subscription is installed before the first read
 * and an event during a read triggers exactly one more; a failed read is a
 * state, not an old roster shown as current. See `docs/development-plan.md`,
 * "TUI roster feed and dialog constraints".
 */

import { createSignal } from "solid-js"

import type { RosterRequest, RosterSource } from "../host/tui.ts"
import { readRosterPayload } from "../rpc.ts"
import type { RosterState } from "./view.ts"

/**
 * Slow floor under the live events: events can be missed, and one request a
 * minute keeps a missed event from freezing the view forever.
 */
const REFRESH_MS = 60_000

export interface RosterFeed {
  readonly state: () => RosterState
  /**
   * One snapshot of the session's own scope, and the refresh floor starts
   * ticking under the events. The session is what says which scope that is.
   */
  open(sessionID?: string): void
  /**
   * Reads `scope` instead of the session's own, or the session's own again when
   * omitted. Used by the dialog's preview of the default scope.
   */
  showScope(scope?: string): void
  /** Stops the refresh floor; the subscription stays until dispose. */
  close(): void
  /** Ends the subscription; reads still in flight stop updating the state. */
  dispose(): void
}

export function createRosterFeed(
  source: RosterSource,
  options: { readonly refreshMs?: number } = {},
): RosterFeed {
  const refreshMs = options.refreshMs ?? REFRESH_MS
  const [state, setState] = createSignal<RosterState>({ kind: "loading" })
  let reading = false
  let stale = false
  let closed = false
  let refresh: ReturnType<typeof setInterval> | undefined
  let sessionID: string | undefined
  let preview: string | undefined

  const request = (): RosterRequest => ({
    ...(sessionID === undefined ? {} : { sessionID }),
    ...(preview === undefined ? {} : { scope: preview }),
  })

  const read = (): void => {
    if (closed) return
    if (reading) {
      // The answer in flight may predate whatever asked for this read, so it is
      // followed by exactly one more.
      stale = true
      return
    }
    reading = true
    void source
      .read(request())
      .then((answer) => {
        if (closed) return
        const payload = readRosterPayload(answer)
        // A malformed answer is its own state: rendering it as a roster would
        // claim more than the view knows.
        setState(payload === undefined ? { kind: "unreadable" } : { kind: "payload", payload })
      })
      .catch((cause: unknown) => {
        if (closed) return
        setState({ kind: "failed", reason: failureText(cause) })
      })
      .finally(() => {
        reading = false
        if (stale) {
          stale = false
          read()
        }
      })
  }

  // Before the first read, never after: see docs/development-plan.md, "TUI roster feed and dialog constraints".
  const stop = source.onChange(() => read())

  return {
    state,
    open: (openedSessionID) => {
      sessionID = openedSessionID
      // Every opening starts at the session's own scope, not at the page the
      // last opening previewed.
      preview = undefined
      read()
      if (refresh === undefined) refresh = setInterval(() => read(), refreshMs)
    },
    showScope: (scope) => {
      preview = scope
      read()
    },
    close: () => {
      if (refresh === undefined) return
      clearInterval(refresh)
      refresh = undefined
    },
    dispose: () => {
      closed = true
      stop()
      if (refresh !== undefined) clearInterval(refresh)
      refresh = undefined
    },
  }
}

/**
 * An RPC failure arrives as a plain `{ type, message }` object rather than an
 * Error (`docs/research/tui-surface-data-path.md` §1.4); anything else is shown
 * by whatever it can say about itself.
 */
export function failureText(cause: unknown): string {
  if (cause !== null && typeof cause === "object" && "message" in cause) {
    const message = (cause as { message: unknown }).message
    if (typeof message === "string") return message
  }
  return cause instanceof Error ? cause.message : String(cause)
}
