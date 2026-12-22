/**
 * Reading the roster for a list action.
 *
 * The two list actions differ only in which peers they show, so what they share
 * lives here: publishing the caller first (so the row the model reads back is
 * one this session will answer to), rendering a row, and turning a refusal into
 * the text the model reads.
 */

import { describeError, failure, type ErrorCode, type Failure } from "../domain/errors.ts"
import { resolvePeer } from "../domain/addressing.ts"
import type { ActionResult, Peer, SessionID } from "../domain/types.ts"
import type { ToolCall } from "../host/tools.ts"
import type { Roster } from "../peers/roster.ts"
import { refusal } from "./delivery.ts"

interface RosterView {
  /** The calling session's own row, as published for this call. */
  readonly self: Peer
  /** Every live peer in this instance's scope, self included. */
  readonly peers: readonly Peer[]
}

export async function readRoster(roster: Roster, caller: SessionID): Promise<RosterView> {
  // The caller's own row says which scope it belongs to; that row is published
  // first, so the scope is the one the session was just moved to, not the one
  // this instance was configured with.
  const published = await roster.publish(caller)
  const { peers } = await roster.report(published.scope)
  return { self: peers.find((peer) => peer.sessionID === caller) ?? published, peers }
}

type RosterRead =
  | { readonly ok: true; readonly view: RosterView }
  | { readonly ok: false; readonly failure: Failure }

/** Reads the roster, turning a host/storage failure into the refusal callers return. */
export async function readRosterOrFailure(roster: Roster, caller: SessionID): Promise<RosterRead> {
  try {
    return { ok: true, view: await readRoster(roster, caller) }
  } catch (error) {
    return { ok: false, failure: failure("E_NOT_CONNECTED", describeError(error)) }
  }
}

type TargetResolution =
  | { readonly ok: true; readonly peer: Peer }
  | { readonly ok: false; readonly result: ActionResult }

/** Resolves a target through the shared addressing rules and fails closed. */
export function resolveTarget(view: RosterView, target: string, callerID: SessionID): TargetResolution {
  const resolution = resolvePeer(target, view.peers, callerID)
  if (resolution.kind === "self") return { ok: false, result: refusal(failure("E_SELF_TARGET")) }
  if (resolution.kind === "not-found") {
    return { ok: false, result: refusal(failure("E_TARGET_NOT_FOUND", target)) }
  }
  if (resolution.kind === "ambiguous") {
    return {
      ok: false,
      result: refusal(failure("E_TARGET_AMBIGUOUS", target), {
        candidates: resolution.candidates.map((peer) => peer.sessionID),
      }),
    }
  }
  // The same check catches a target that names the caller by title or prefix.
  if (resolution.peer.sessionID === callerID) {
    return { ok: false, result: refusal(failure("E_SELF_TARGET")) }
  }
  return { ok: true, peer: resolution.peer }
}

/**
 * What a row carries into the tool result's details, for a caller that reads them.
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

export function failed(code: ErrorCode, detail = ""): ActionResult {
  const { reason } = failure(code, detail)
  return { text: reason, details: { code, reason } }
}

interface RosterListing {
  readonly text: string
  readonly peers: readonly Peer[]
  readonly extraDetails?: Readonly<Record<string, unknown>>
}

/** Shared flow of the list actions: disabled check, roster read, row details. */
export async function rosterListing(
  roster: Roster | undefined,
  call: ToolCall,
  render: (view: RosterView) => RosterListing,
): Promise<ActionResult> {
  if (roster === undefined) return failed("E_DISABLED")
  try {
    const view = await readRoster(roster, call.sessionID)
    const listing = render(view)
    return {
      text: listing.text,
      details: {
        roster: {
          peers: listing.peers.map((peer) => peerDetails(peer, call.sessionID)),
          total: listing.peers.length,
          ...listing.extraDetails,
        },
      },
    }
  } catch (error) {
    return failed("E_NOT_CONNECTED", describeError(error))
  }
}
