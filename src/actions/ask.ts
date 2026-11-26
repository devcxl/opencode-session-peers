/**
 * The `ask` action: one question, one peer, and the call blocks until it is
 * answered (询问).
 *
 * A question is a message plus a record: the record is what lets an answer find
 * its way back even when a *different* instance serves the answering session,
 * so it is published before the question is delivered and nothing is left
 * behind if the delivery is refused.
 *
 * A wait may end with an answer, a timeout, interruption or a local cancellation.
 * Once the waiter has stopped, later answers normally use an ordinary message;
 * a reply racing that transition can still land in the old slot (ADR-0007).
 */

import { randomUUID } from "node:crypto"

import { askInterrupted, askTimeout, describeError, failure } from "../domain/errors.ts"
import { replyResult } from "../domain/format.ts"
import { resolvePeer } from "../domain/addressing.ts"
import { admitInbound, canStartAsk, outstandingAsksFrom } from "../domain/policy.ts"
import type { ActionResult, AskRecord } from "../domain/types.ts"
import type { Config } from "../config.ts"
import type { SessionLookup } from "../host/session.ts"
import type { PluginStorage } from "../host/storage.ts"
import { invalidPeerAskWait, type PeerAskWaitHandle, type ToolCall } from "../host/tools.ts"
import type { Roster } from "../peers/roster.ts"
import { readAsks, replyPollMs, waitForReply, type LocalAskWaits, type ReplyWait } from "../ask/handshake.ts"
import { deliverTo, refusal } from "./delivery.ts"
import { readMessage, readText } from "./input.ts"
import { probeParent } from "./parked-parent.ts"
import { readRoster, peerDetails, type RosterView } from "./roster-view.ts"

const WAITER_UNAVAILABLE: ActionResult = {
  text: "Peer ask waiter is unavailable.",
  details: {
    answered: false,
    delivered: false,
    outcome: "unavailable",
    code: "E_NOT_CONNECTED",
    reason: "Peer ask waiter is unavailable.",
    retryable: false,
  },
}

const INTERRUPTED_BEFORE_DELIVERY: ActionResult = {
  text: "Peer ask was interrupted before delivery.",
  details: {
    answered: false,
    delivered: false,
    outcome: "interrupted",
    code: "E_ASK_INTERRUPTED",
    reason: "Peer ask was interrupted before delivery.",
    retryable: false,
  },
}

export interface AskDeps {
  readonly config: Config
  readonly sessions: SessionLookup
  readonly storage: PluginStorage
  /** Absent while the plugin is disabled: a disabled instance publishes nothing. */
  readonly roster?: Roster
  /** Reports what went wrong in a way the caller can see but the ask survives. */
  readonly warn: (message: string) => void
  readonly waits: LocalAskWaits
}

export async function askAction(deps: AskDeps, call: ToolCall, input: unknown): Promise<ActionResult> {
  const { roster, storage } = deps
  if (roster === undefined) return refusal(failure("E_DISABLED"))

  const message = readMessage(input)
  if (!message.ok) return refusal(message.failure)
  const target = readText(input, "to")

  let view: RosterView
  try {
    view = await readRoster(roster, call.sessionID)
  } catch (error) {
    return refusal(failure("E_NOT_CONNECTED", describeError(error)))
  }

  const resolution = resolvePeer(target, view.peers, call.sessionID)
  if (resolution.kind === "self") return refusal(failure("E_SELF_TARGET"))
  if (resolution.kind === "not-found") return refusal(failure("E_TARGET_NOT_FOUND", target))
  if (resolution.kind === "ambiguous") {
    return refusal(failure("E_TARGET_AMBIGUOUS", target), {
      candidates: resolution.candidates.map((peer) => peer.sessionID),
    })
  }

  const peer = resolution.peer
  if (peer.sessionID === call.sessionID) return refusal(failure("E_SELF_TARGET"))

  // A question is one direction of an ask/reply exchange, so a peer that
  // accepts messages only as replies still admits it.
  const admission = admitInbound({ declared: peer.inboundTrigger, exchange: true })
  if (!admission.ok) return refusal(failure(admission.code, target), { sessionID: peer.sessionID })

  // The supervisor channel (ADR-0002): a parent inside a `subagent` call that
  // has not returned cannot drain its inbox, so the question would reach it only
  // after the wait for it had ended. Refuse before anything is written or
  // delivered, and say what to do with the question instead. A parent whose
  // transcript cannot be read is asked, not refused.
  const probe = await probeParent({
    sessions: deps.sessions,
    parentID: view.self.parentID,
    targetID: peer.sessionID,
    warn: deps.warn,
  })
  if (probe.parking === "parked") {
    return refusal(failure("E_TARGET_UNREACHABLE", peer.title), {
      sessionID: peer.sessionID,
      parentProbe: probe.parking,
    })
  }

  const now = Date.now()
  let asks: readonly AskRecord[]
  try {
    asks = await readAsks(storage)
  } catch (error) {
    return refusal(failure("E_NOT_CONNECTED", describeError(error)))
  }
  const inFlight = outstandingAsksFrom(asks, call.sessionID, now)
  const targetAskedUs = outstandingAsksFrom(asks, peer.sessionID, now).some(
    (ask) => ask.targetSessionID === call.sessionID,
  )
  const canStart = canStartAsk({ askInFlight: inFlight.length > 0, targetAskToUs: targetAskedUs })
  if (!canStart.ok) return refusal(failure(canStart.code, peer.title), { sessionID: peer.sessionID })

  const selection = call.peerAskWait
  if (selection === invalidPeerAskWait) return WAITER_UNAVAILABLE
  const port = selection
  let handle: PeerAskWaitHandle | undefined
  if (port !== undefined) {
    // Pre-interrupt: do not open a journal/waiter after the turn is gone.
    if (call.signal.aborted) return INTERRUPTED_BEFORE_DELIVERY
    let opened: unknown
    try {
      opened = await port.open()
    } catch {
      // Static and opaque: the caller must not infer that no ask/journal write
      // happened, and no error, session, key or owner is exposed.
      return WAITER_UNAVAILABLE
    }
    if (!isPeerAskWaitHandle(opened)) return WAITER_UNAVAILABLE
    handle = opened
    if (call.signal.aborted) {
      await closeWaiter(handle, deps.warn)
      return INTERRUPTED_BEFORE_DELIVERY
    }
  }

  const complete = async (): Promise<ActionResult> => {
    // A held port open must not consume the ask timeout. Without a port the
    // original timestamp path is unchanged.
    const createdAt = port === undefined ? now : Date.now()
    const askID = randomUUID()
    const ask: AskRecord = {
      askID,
      askerSessionID: call.sessionID,
      askerInstanceID: view.self.instanceID,
      askerTitle: view.self.title,
      targetSessionID: peer.sessionID,
      question: message.value.message,
      createdAt,
      expiresAt: createdAt + deps.config.askTimeoutMs,
    }
    try {
      await storage.asks.write(askID, ask)
    } catch (error) {
      return refusal(failure("E_NOT_CONNECTED", describeError(error)))
    }
    // Port-only: cancellation can arrive while the first write is awaited.
    // Clean the record before returning; never deliver after that point.
    if (port !== undefined && call.signal.aborted) {
      const cleanupError = await clearRecords(storage, askID)
      if (cleanupError !== undefined)
        safeWarn(deps.warn, "Peer ask cleanup failed after an interrupted ask write.")
      return INTERRUPTED_BEFORE_DELIVERY
    }

    // A question is the one message shape that expects a reply, so it is the one
    // that carries the instruction on how to answer; even here `replyHint: false`
    // takes it away.
    const attempt = await deliverTo(deps, {
      from: view.self,
      to: peer,
      body: { text: message.value.message, attachments: message.value.attachments },
      exchange: true,
      expectsReply: true,
      detail: target,
    })
    if (attempt.kind === "refused") {
      // No question was asked, so no record may be left waiting for an answer.
      const cleanupError = await clearRecords(storage, askID)
      return withDetail(attempt.refusal, "cleanupError", cleanupError)
    }
    if (attempt.kind === "unknown") {
      const recordError = await endWait(storage, ask)
      return {
        text: attempt.result.text,
        details: { ...attempt.result.details, askID, ...(recordError === undefined ? {} : { recordError }) },
      }
    }

    let wait: ReplyWait
    const cancellation = new AbortController()
    deps.waits.set(askID, { sessionID: call.sessionID, controller: cancellation })
    try {
      wait = await waitForReply({
        replies: storage.replies,
        askID,
        expiresAt: ask.expiresAt,
        pollMs: replyPollMs(deps.config.askTimeoutMs),
        signal: AbortSignal.any([call.signal, cancellation.signal]),
      })
    } catch (error) {
      // The host stopped answering our reads of the reply slot. The question is
      // delivered, so the wait ends the way a timeout does: nobody is listening
      // any more, so a late answer has to arrive as an ordinary message.
      const recordError = await endWait(storage, ask)
      const stopped = failure("E_NOT_CONNECTED", describeError(error))
      return {
        text: stopped.reason,
        details: {
          answered: false,
          delivered: true,
          outcome: "accepted",
          delivery: attempt.delivery,
          code: stopped.code,
          reason: stopped.reason,
          askID,
          ...(recordError === undefined ? {} : { recordError }),
          ...peerDetails(peer, call.sessionID),
        },
      }
    } finally {
      deps.waits.delete(askID)
    }

    if (wait.kind === "replied") {
      const cleanupError = await clearRecords(storage, askID)
      return withDetail(
        {
          text: replyResult(wait.reply.fromTitle, {
            text: wait.reply.text,
            attachments: wait.reply.attachments,
          }),
          details: { answered: true, askID, ...peerDetails(peer, call.sessionID) },
        },
        "cleanupError",
        cleanupError,
      )
    }

    if (wait.kind === "timeout") {
      const stop = askTimeout({
        target: peer.title,
        askID,
        timeoutMs: deps.config.askTimeoutMs,
        delivery: attempt.delivery,
      })
      return {
        text: stop.reason,
        details: {
          answered: false,
          delivered: true,
          outcome: "accepted",
          delivery: attempt.delivery,
          code: stop.code,
          reason: stop.reason,
          retryable: false,
          askID,
          ...peerDetails(peer, call.sessionID),
        },
      }
    }

    if (cancellation.signal.aborted) {
      const recordError = await endWait(storage, ask)
      return {
        text: `Local wait for ${askID} was cancelled. The question was not withdrawn; the recipient may still act on it.`,
        details: {
          answered: false,
          cancelled: true,
          delivered: true,
          outcome: "accepted",
          code: "E_ASK_CANCELLED",
          askID,
          ...(recordError === undefined ? {} : { recordError }),
          ...peerDetails(peer, call.sessionID),
        },
      }
    }

    // Interrupted: the wait is over, so the record must stop saying otherwise —
    // a reply that arrives afterwards is delivered as an ordinary message.
    const recordError = await endWait(storage, ask)
    const stop = askInterrupted({ target: peer.title, askID })
    return {
      text: stop.reason,
      details: {
        answered: false,
        delivered: true,
        outcome: "accepted",
        delivery: attempt.delivery,
        code: stop.code,
        reason: stop.reason,
        askID,
        ...(recordError === undefined ? {} : { recordError }),
        ...peerDetails(peer, call.sessionID),
      },
    }
  }
  if (handle === undefined) return complete()
  try {
    return await complete()
  } finally {
    // Close only this local waiter, after the write/deliver/wait/cleanup path
    // has ended. It says nothing about the tool record or runner idle.
    await closeWaiter(handle, deps.warn)
  }
}

/**
 * The question and its slot go together, whatever happened to the wait. A
 * failure here is reported rather than thrown: the caller already has the
 * answer (or the refusal) in hand, and a leftover record only wastes a slot.
 */
async function clearRecords(storage: PluginStorage, askID: string): Promise<string | undefined> {
  const errors: string[] = []
  try {
    await storage.replies.remove(askID)
  } catch (error) {
    errors.push(describeError(error))
  }
  try {
    await storage.asks.remove(askID)
  } catch (error) {
    errors.push(describeError(error))
  }
  return errors.length > 0 ? errors.join("; ") : undefined
}

/** Moves the deadline to now: the asker has stopped waiting for this answer. */
async function endWait(storage: PluginStorage, ask: AskRecord): Promise<string | undefined> {
  try {
    await storage.asks.write(ask.askID, { ...ask, expiresAt: Date.now() })
    return undefined
  } catch (error) {
    return describeError(error)
  }
}

/** A close failure warning never carries the exception, session, key or owner. */
const PEER_ASK_CLOSE_WARNING = "Peer ask waiter close failed."

function isPeerAskWaitHandle(value: unknown): value is PeerAskWaitHandle {
  try {
    return typeof value === "object" && value !== null && typeof (value as { readonly close?: unknown }).close === "function"
  } catch {
    return false
  }
}

function safeWarn(warn: (message: string) => void, message: string): void {
  try {
    warn(message)
  } catch {
    // A throwing warning must not replace the business result.
  }
}

async function closeWaiter(handle: PeerAskWaitHandle, warn: (message: string) => void): Promise<void> {
  try {
    await handle.close()
  } catch {
    safeWarn(warn, PEER_ASK_CLOSE_WARNING)
  }
}

/** Adds a cleanup report to a result that already stands on its own. */
function withDetail(result: ActionResult, key: string, message: string | undefined): ActionResult {
  if (message === undefined) return result
  return { text: result.text, details: { ...result.details, [key]: message } }
}
