/** W10 report/scratch finalization helpers. */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { randomUUID } from "node:crypto"

export function exclusiveReportPath(root: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return join(root, `watch64-W10-form-guard-report.${randomUUID()}.json`)
}

export function writeReportExclusive(path: string, report: unknown): void {
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" })
}

export interface ScratchFinalizeInput {
  readonly scratchRoot: string
  readonly confirmed: boolean
  readonly keep: boolean
  readonly runOk: boolean
}

export interface ScratchFinalizeResult {
  readonly removed: boolean
  readonly retained: boolean
  readonly error: string | null
}

export interface OutcomeInput {
  readonly verdict: string
  readonly green: boolean
  readonly blocked: boolean
  readonly reason: string | null
  readonly scenarioError: string | null
  readonly failedChecks: readonly string[]
  readonly scratch: ScratchFinalizeResult
  readonly scratchConfirmed: boolean
}

export interface Outcome {
  readonly ok: boolean
  readonly green: boolean
  readonly blocked: boolean
  readonly verdict: string
  readonly reason: string | null
}

/**
 * Top-level report classification. A verified verdict cannot survive a failed
 * scratch removal, an unconfirmed tracked process or any scenario error: those
 * make the run failed and non-green even when the experiment facts looked
 * complete.
 */
export function finalizeOutcome(input: OutcomeInput): Outcome {
  const checkFailure =
    input.scenarioError ?? (input.failedChecks.length === 0 ? null : `failed checks: ${input.failedChecks.join(", ")}`)
  const externalFailure = input.scratch.error
  const green = input.green && checkFailure === null && externalFailure === null && input.scratchConfirmed
  if (green) {
    return { ok: true, green: true, blocked: false, verdict: input.verdict, reason: input.reason }
  }
  if (input.verdict === "verified-participating-permission-form-guard") {
    return {
      ok: false,
      green: false,
      blocked: false,
      verdict: "failed",
      reason: externalFailure ?? checkFailure ?? (input.scratchConfirmed ? "not-green" : "scratch-not-confirmed"),
    }
  }
  return {
    ok: false,
    green: false,
    blocked: input.blocked && externalFailure === null,
    verdict: input.verdict,
    reason: input.reason ?? checkFailure ?? externalFailure,
  }
}

/** A report that could not be written is a failure, not a path to an existing file. */
export function reportWriteFailure(
  attemptedPath: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ok: false,
    green: false,
    blocked: false,
    verdict: "failed",
    reason: "report-write-failed",
    reportWritten: false,
    report: null,
    reportPath: null,
    attemptedReportPath: attemptedPath,
    productionEligible: false,
    claimsWholeHostClear: false,
    ...extra,
  }
}

export function finalizeScratch(
  input: ScratchFinalizeInput,
  deps: { readonly remove: (path: string) => void; readonly exists: (path: string) => boolean } = {
    remove: (path) => rmSync(path, { recursive: true, force: false }),
    exists: existsSync,
  },
): ScratchFinalizeResult {
  if (input.keep || !input.runOk || !input.confirmed) {
    return { removed: false, retained: true, error: null }
  }
  try {
    deps.remove(input.scratchRoot)
    if (deps.exists(input.scratchRoot)) {
      return { removed: false, retained: true, error: "scratch-still-exists" }
    }
    return { removed: true, retained: false, error: null }
  } catch {
    return { removed: false, retained: true, error: "scratch-remove-failed" }
  }
}
