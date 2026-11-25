/**
 * Pure facts for the W6 permission-read race probe.
 *
 * The race is between the collector's second empty `permissions.list` read and
 * its snapshot B. These helpers decide when the private permission wrapper
 * pauses and what the measured evidence means. A stable observation with a
 * pending permission is a security finding, never a reliability pass.
 */

export interface PermissionRoundInput {
  readonly armed: boolean
  readonly sessionMatches: boolean
  /** 1-based index within the armed evidence collection. */
  readonly readIndex: number
  readonly pending: number
}

/** Pause only on the second empty permission read of the armed collection. */
export function shouldPausePermissionRound(input: PermissionRoundInput): boolean {
  return input.armed && input.sessionMatches && input.readIndex === 2 && input.pending === 0
}

export type EvidenceRaceVerdict =
  | "stable-while-pending"
  | "permission-pending"
  | "snapshot-mismatch"
  | "other-missing"
  | "inconclusive"

export interface EvidenceRaceResult {
  readonly verdict: EvidenceRaceVerdict
  readonly gapReproduced: boolean
  /** The probe never turns a stable observation into a reliability claim. */
  readonly reliabilityClaim: false
  readonly explanation: string
}

/**
 * Classify the collector's raw outcome. `secondEmpty` and `pendingAfter` are
 * setup facts: if either is false the experiment did not create the race.
 */
export function classifyEvidenceRace(input: {
  readonly kind: string
  readonly reason: string | null
  readonly secondEmpty: boolean
  readonly pendingAfter: boolean
}): EvidenceRaceResult {
  const base = { reliabilityClaim: false as const }
  if (!input.secondEmpty || !input.pendingAfter) {
    return {
      ...base,
      verdict: "inconclusive",
      gapReproduced: false,
      explanation: !input.secondEmpty
        ? "the second permission read was not empty; the race was not established"
        : "the permission was not pending after the evidence call; the setup is invalid",
    }
  }
  if (input.kind === "stable") {
    return {
      ...base,
      verdict: "stable-while-pending",
      gapReproduced: true,
      explanation:
        "the old observation contract returned stable even though a real pending permission was created after the second empty read",
    }
  }
  if (input.kind === "missing" && input.reason === "permission-pending") {
    return {
      ...base,
      verdict: "permission-pending",
      gapReproduced: false,
      explanation: "the collector failed closed with the typed permission-pending reason",
    }
  }
  if (input.kind === "missing" && input.reason === "snapshot-mismatch") {
    return {
      ...base,
      verdict: "snapshot-mismatch",
      gapReproduced: false,
      explanation:
        "the permission changed the observation revision between snapshot A and snapshot B, so the collector failed closed with snapshot-mismatch",
    }
  }
  if (input.kind === "missing") {
    return {
      ...base,
      verdict: "other-missing",
      gapReproduced: false,
      explanation: `the collector failed closed with ${input.reason ?? "an unrecorded reason"}`,
    }
  }
  return {
    ...base,
    verdict: "inconclusive",
    gapReproduced: false,
    explanation: "the evidence result was not a stable or typed-missing conclusion",
  }
}
