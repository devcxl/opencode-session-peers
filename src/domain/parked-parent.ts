/**
 * The parked-parent rule (ADR-0002).
 *
 * A parent inside a running `subagent` call cannot drain its inbox until that
 * call returns, so an ask to it would stall for the full timeout. The rule
 * therefore reads any running `subagent` call in the parent's transcript as
 * parked; an unprovable parent is still asked, not refused. Measurements and
 * the decision are in ADR-0002 and `docs/research/parked-parent-signal.md`.
 */

import type { SessionID, ToolCallRecord } from "./types.ts"

/** The host's own tool for spawning a subagent session. */
const SUBAGENT_TOOL = "subagent"

export type ParentParking =
  /** No session spawned the caller: there is no supervisor channel here. */
  | "not-parent"
  /** The parent is inside a `subagent` call that has not returned. */
  | "parked"
  /** The parent's transcript shows no such call, so an ask may reach it. */
  | "answerable"
  /** The parent's transcript could not be read; the ask proceeds and may still be answered. */
  | "unknown"

export interface ParentParkingInput {
  /** The caller's parent, as the caller's own session record declares it. */
  readonly parentID?: SessionID
  /** The parent's transcript tool calls, or undefined when they could not be read. */
  readonly calls?: readonly ToolCallRecord[]
}

export function parentParking(input: ParentParkingInput): ParentParking {
  if (input.parentID === undefined) return "not-parent"
  if (input.calls === undefined) return "unknown"
  return input.calls.some(isRunningSubagentCall) ? "parked" : "answerable"
}

function isRunningSubagentCall(call: ToolCallRecord): boolean {
  return call.name === SUBAGENT_TOOL && call.status === "running"
}
