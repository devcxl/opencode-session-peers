/**
 * Pure decision for the optional legacy negative's scratch tree.
 *
 * The tree is evidence, so it may only be removed after the process is gone
 * **and** its port is closed. A failed or unconfirmed stop keeps the tree for
 * diagnosis; it must never turn a false cleanup into a green result.
 */

export type LegacyScratchReason =
  | "no-scratch"
  | "unexpected-capability-retained"
  | "process-not-stopped-retained"
  | "port-open-retained"
  | "stopped-and-port-closed"

export interface LegacyScratchInput {
  readonly hasScratch: boolean
  /** A capability that should not exist is kept for inspection. */
  readonly unexpectedCapability: boolean
  /** The process is gone (SIGTERM/SIGKILL observation). */
  readonly processStopped: boolean
  /** The loopback port no longer accepts connections. */
  readonly portClosed: boolean
}

export interface LegacyScratchDecision {
  readonly remove: boolean
  readonly reason: LegacyScratchReason
}

export function decideLegacyScratchRemoval(input: LegacyScratchInput): LegacyScratchDecision {
  if (!input.hasScratch) return { remove: false, reason: "no-scratch" }
  if (input.unexpectedCapability) {
    return { remove: false, reason: "unexpected-capability-retained" }
  }
  if (!input.processStopped) return { remove: false, reason: "process-not-stopped-retained" }
  if (!input.portClosed) return { remove: false, reason: "port-open-retained" }
  return { remove: true, reason: "stopped-and-port-closed" }
}
