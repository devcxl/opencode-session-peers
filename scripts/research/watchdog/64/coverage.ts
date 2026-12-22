/**
 * Coverage is reported from checkpoints, not from the plan.
 *
 * A claim appears in `verified` only when its scenario group finished, no check
 * with one of its prefixes failed, and every required check is present and
 * green. This keeps a mid-scenario abort, a journal-only run or an early boot
 * failure from looking like the full core run passed.
 */

export type CoverageGroup = "core" | "journal" | "typed" | "watch" | "wait" | "child" | "cascade" | "restart" | "isolation"

export interface CheckOutcome {
  readonly name: string
  readonly ok: boolean
}

export interface CoverageClaim {
  readonly name: string
  readonly group: CoverageGroup
  /** Failed checks whose name starts with one of these prefixes exclude the claim. */
  readonly prefixes: readonly string[]
  /** Exact check names that must all be present and green. */
  readonly requires?: readonly string[]
}

export function verifiedCoverage(
  claims: readonly CoverageClaim[],
  completed: ReadonlySet<CoverageGroup>,
  checks: readonly CheckOutcome[],
): string[] {
  return claims
    .filter((claim) => completed.has(claim.group))
    .filter(
      (claim) =>
        !checks.some(
          (check) =>
            !check.ok && claim.prefixes.some((prefix) => check.name === prefix || check.name.startsWith(prefix)),
        ),
    )
    .filter((claim) => (claim.requires ?? []).every((name) => checks.some((check) => check.name === name && check.ok)))
    .map((claim) => claim.name)
}
