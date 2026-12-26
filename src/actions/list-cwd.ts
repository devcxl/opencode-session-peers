/**
 * The `list-cwd` action: only the peers working in this session's directory.
 *
 * Panes and other directories are out of scope; the caller's own directory is
 * the one a session can speak about. The header names the directory because
 * the same rows mean different things in a different directory.
 */

import { rosterRow } from "../domain/format.ts"
import type { ActionResult } from "../domain/types.ts"
import type { ToolCall } from "../host/tools.ts"
import type { Roster } from "../peers/roster.ts"
import { rosterListing } from "./roster-view.ts"

export interface ListCwdDeps {
  /** Absent while the plugin is disabled: a disabled instance publishes nothing. */
  readonly roster?: Roster
}

export async function listCwdAction(deps: ListCwdDeps, call: ToolCall): Promise<ActionResult> {
  return rosterListing(deps.roster, call, (view) => {
    const directory = view.self.directory
    // No "same cwd" tag: the header already says every row is in this cwd.
    const here = view.peers.filter(
      (peer) => peer.sessionID !== view.self.sessionID && peer.directory === directory,
    )
    const rows = here.map((peer) => rosterRow(peer, { self: false, sameDirectory: false }))

    return {
      text:
        here.length === 0
          ? "No other sessions in this directory."
          : [`**Other sessions (cwd: ${directory}):**`, ...rows].join("\n"),
      peers: here,
      extraDetails: { cwd: directory },
    }
  })
}
