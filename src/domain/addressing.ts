/**
 * Turning what the model wrote into a peer.
 *
 * Resolution tries exact session id, then a case-insensitive exact title, then
 * an id prefix, and fails closed on more than one match instead of guessing:
 * a guessed recipient is how a message ends up in the wrong session. (The
 * order is ported; see `docs/research/pi-intercom.md`.)
 */

import type { Peer, SessionID } from "./types.ts"

export type Resolution =
  | { kind: "resolved"; peer: Peer }
  | { kind: "self" }
  | { kind: "ambiguous"; candidates: readonly Peer[] }
  | { kind: "not-found" }

export function resolvePeer(target: string, peers: readonly Peer[], selfID: SessionID): Resolution {
  const wanted = target.trim()
  if (wanted.length === 0) return { kind: "not-found" }
  if (wanted === selfID) return { kind: "self" }

  const byID = peers.find((peer) => peer.sessionID === wanted)
  if (byID !== undefined) return { kind: "resolved", peer: byID }

  const wantedLower = wanted.toLowerCase()
  const byTitle = peers.filter((peer) => peer.title.toLowerCase() === wantedLower)
  if (byTitle.length === 1) return { kind: "resolved", peer: byTitle[0]! }
  if (byTitle.length > 1) return { kind: "ambiguous", candidates: byTitle }

  const byPrefix = peers.filter((peer) => peer.sessionID.startsWith(wanted))
  if (byPrefix.length === 1) return { kind: "resolved", peer: byPrefix[0]! }
  if (byPrefix.length > 1) return { kind: "ambiguous", candidates: byPrefix }

  return { kind: "not-found" }
}
