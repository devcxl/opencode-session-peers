/**
 * The `list` action.
 *
 * Everything the calling session can address, itself included: the original's
 * split of "Current session" from "Other sessions" is kept, because the model
 * needs the self row to check that it is on the roster at all, and the id
 * prefix is the target it will write back.
 */

import { rosterRow } from "../domain/format.ts"
import type { ActionResult } from "../domain/types.ts"
import type { ToolCall } from "../host/tools.ts"
import type { Roster } from "../peers/roster.ts"
import { rosterListing } from "./roster-view.ts"

export interface ListDeps {
  /** Absent while the plugin is disabled: a disabled instance publishes nothing. */
  readonly roster?: Roster
}

export async function listAction(deps: ListDeps, call: ToolCall): Promise<ActionResult> {
  return rosterListing(deps.roster, call, (view) => {
    const selfRow = rosterRow(view.self, { self: true, sameDirectory: false })
    const others = view.peers
      .filter((peer) => peer.sessionID !== view.self.sessionID)
      .map((peer) =>
        rosterRow(peer, { self: false, sameDirectory: peer.directory === view.self.directory }),
      )

    return {
      text: [
        "**Current session:**",
        selfRow,
        "",
        // The original's wording: with nobody else connected there is no
        // "Other sessions" block to head.
        others.length > 0 ? `**Other sessions:**\n${others.join("\n")}` : "No other sessions connected.",
      ].join("\n"),
      peers: view.peers,
    }
  })
}
