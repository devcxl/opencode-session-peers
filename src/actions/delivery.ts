/**
 * Handing one message to one peer, and the result shapes around it.
 *
 * Every message this plugin delivers ends the same way — a question, an answer,
 * or a plain send: the recipient's own declaration decides whether it is
 * admitted at all, the roster decides when it lands, and the body is rendered
 * identically, so a peer reads the same shape from every path. The refusal and
 * admission shapes live here too, because `send`, `ask`, `reply` and `handover`
 * report them the same way: the text the model reads, the code and reason in
 * the details, and the peer fields every result carries.
 */

import type { Config } from "../config.ts"
import { describeError, failure, type Failure } from "../domain/errors.ts"
import { inboundMessage } from "../domain/format.ts"
import { admitInbound, deliveryFor } from "../domain/policy.ts"
import type { ActionResult, Delivery, MessageBody, Peer, SessionID } from "../domain/types.ts"
import type { SessionLookup } from "../host/session.ts"

export interface DeliveryDeps {
  readonly config: Config
  readonly sessions: SessionLookup
}

export interface DeliveryRequest {
  readonly from: Peer
  readonly to: Peer
  readonly body: MessageBody
  /** True for a question or an answer to one: a peer that declared "replies" admits these. */
  readonly exchange: boolean
  /**
   * True for a question and nothing else: the asker is blocked, so the hint
   * tells the receiver how its answer travels back. A send, an answer and a
   * handover all leave nothing to answer.
   */
  readonly expectsReply: boolean
  readonly meta?: string
  /** How the model referred to the target, for the refusal text. */
  readonly detail: string
}

export type DeliveryAttempt =
  | { readonly kind: "delivered"; readonly delivery: Delivery }
  | { readonly kind: "refused"; readonly refusal: ActionResult }
  | { readonly kind: "unknown"; readonly result: ActionResult }

export async function deliverTo(deps: DeliveryDeps, request: DeliveryRequest): Promise<DeliveryAttempt> {
  const admission = admitInbound({ declared: request.to.inboundTrigger, exchange: request.exchange })
  if (!admission.ok) {
    return {
      kind: "refused",
      refusal: refusal(failure(admission.code, request.detail), { sessionID: request.to.sessionID }),
    }
  }

  const delivery = deliveryFor({ status: request.to.status, busyDelivery: request.to.busyDelivery })
  const text = inboundMessage({
    from: request.from,
    body: request.body,
    // The option can only take the instruction away: a hint on a message that
    // expects no reply would send the receiver to a refusal (issue #24).
    replyHint: request.expectsReply && deps.config.replyHint,
    ...(request.meta === undefined ? {} : { meta: request.meta }),
  })

  try {
    await deps.sessions.prompt({ sessionID: request.to.sessionID, text, delivery })
  } catch (error) {
    return {
      kind: "unknown",
      result: {
        text: `Delivery to ${JSON.stringify(request.detail)} is unknown: the message may have been accepted. Retrying could create a duplicate.`,
        details: {
          outcome: "unknown",
          code: "E_DELIVERY_FAILED",
          retryable: false,
          sessionID: request.to.sessionID,
          hostError: describeError(error),
        },
      },
    }
  }

  return { kind: "delivered", delivery }
}

/** A failure the model reads as text, with the code kept for the result details. */
export function refusal(f: Failure, extra: Readonly<Record<string, unknown>> = {}): ActionResult {
  return {
    text: f.reason,
    details: {
      delivered: false,
      code: f.code,
      reason: f.reason,
      retryable: f.retryable,
      ...extra,
    },
  }
}

/**
 * What a peer's roster row carries into the tool result's details, for a
 * caller that reads them.
 *
 * Absent fields are left out rather than set to `undefined`: opencode 2.0.29
 * never delivers a tool result whose metadata holds an `undefined` value — the
 * call stays running and the model sees no output at all — and `test/fake-host.ts`
 * refuses one, so this cannot come back.
 */
export function peerDetails(peer: Peer, selfID: SessionID): Readonly<Record<string, unknown>> {
  const details: Record<string, unknown> = {
    sessionID: peer.sessionID,
    title: peer.title,
    directory: peer.directory,
    self: peer.sessionID === selfID,
  }
  if (peer.model !== undefined) details.model = peer.model
  if (peer.status !== undefined) details.status = peer.status
  if (peer.parentID !== undefined) details.parentID = peer.parentID
  return details
}

/**
 * A message the host accepted for a peer. `delivered: true` means host
 * admission, not that the recipient read or processed it; `extra` carries the
 * facts particular to the action that delivered it.
 */
export function acceptedResult(input: {
  readonly text: string
  readonly fromID: SessionID
  readonly peer: Peer
  readonly delivery: Delivery
  readonly extra?: Readonly<Record<string, unknown>>
}): ActionResult {
  return {
    text: input.text,
    details: {
      delivered: true,
      outcome: "accepted",
      delivery: input.delivery,
      ...peerDetails(input.peer, input.fromID),
      ...input.extra,
    },
  }
}
