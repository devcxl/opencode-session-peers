/**
 * Reading the roster and resolving a target for the actions.
 *
 * The actions that address a peer share these steps: publishing the caller
 * first (so the row the model reads back is one this session will answer to),
 * reading the roster in its scope, resolving a target through the fail-closed
 * addressing rules, and rendering the list actions' rows.
 */

import { describeError, failure, type Failure } from "../domain/errors.ts"
import { resolvePeer } from "../domain/addressing.ts"
import type { ActionResult, Peer, SessionID } from "../domain/types.ts"
import type { ToolCall } from "../host/tools.ts"
import type { Roster } from "../peers/roster.ts"
import { peerDetails, refusal } from "./delivery.ts"

interface RosterView {
  /** The calling session's own row, as published for this call. */
  readonly self: Peer
  /** Every live peer in this instance's scope, self included. */
  readonly peers: readonly Peer[]
}

async function readRoster(roster: Roster, caller: SessionID): Promise<RosterView> {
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

/** A list refusal, which reports the failure without delivery fields. */
function failed(f: Failure): ActionResult {
  return { text: f.reason, details: { code: f.code, reason: f.reason } }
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
  if (roster === undefined) return failed(failure("E_DISABLED"))
  const read = await readRosterOrFailure(roster, call.sessionID)
  if (!read.ok) return failed(read.failure)
  const listing = render(read.view)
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
}
