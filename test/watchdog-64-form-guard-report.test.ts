/**
 * Offline W10 report exclusivity and scratch finalization tests.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  exclusiveReportPath,
  finalizeOutcome,
  finalizeScratch,
  reportWriteFailure,
  writeReportExclusive,
} from "../scripts/research/watchdog/64/form-guard-report.ts"

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function root(): string {
  const directory = mkdtempSync(join(tmpdir(), "watchdog-64-w10-report-"))
  scratch.push(directory)
  return directory
}

describe("the W10 report/scratch finalizer", () => {
  test("report paths use a full UUID, are outside scratch, and never overwrite", () => {
    const base = root()
    const scratchRoot = join(base, "scratch")
    const path = exclusiveReportPath(base)
    expect(path.startsWith(`${scratchRoot}/`)).toBe(false)
    expect(path).toMatch(/watch64-W10-form-guard-report\.[0-9a-f-]{36}\.json$/)
    writeReportExclusive(path, { ok: true })
    const before = readFileSync(path, "utf8")
    expect(() => writeReportExclusive(path, { ok: false })).toThrow()
    expect(readFileSync(path, "utf8")).toBe(before)
  })

  test("removes only after a confirmed successful run, and reports removal failure", () => {
    const base = root()
    const scratchRoot = join(base, "scratch")
    mkdirSync(scratchRoot)
    expect(finalizeScratch({ scratchRoot, confirmed: true, keep: false, runOk: true })).toMatchObject({
      removed: true,
      retained: false,
      error: null,
    })
    expect(existsSync(scratchRoot)).toBe(false)

    const kept = join(base, "kept")
    mkdirSync(kept)
    expect(finalizeScratch({ scratchRoot: kept, confirmed: true, keep: true, runOk: true })).toMatchObject({
      removed: false,
      retained: true,
      error: null,
    })
    expect(existsSync(kept)).toBe(true)

    const unconfirmed = join(base, "unconfirmed")
    mkdirSync(unconfirmed)
    expect(finalizeScratch({ scratchRoot: unconfirmed, confirmed: false, keep: false, runOk: true })).toMatchObject({
      removed: false,
      retained: true,
      error: null,
    })
    expect(existsSync(unconfirmed)).toBe(true)
  })

  test("a failed removal is red and retains the path", () => {
    const base = root()
    const scratchRoot = join(base, "failure")
    mkdirSync(scratchRoot)
    const result = finalizeScratch(
      { scratchRoot, confirmed: true, keep: false, runOk: true },
      {
        remove: () => {
          throw new Error("permission-denied")
        },
        exists: () => true,
      },
    )
    expect(result).toEqual({ removed: false, retained: true, error: "scratch-remove-failed" })
    expect(existsSync(scratchRoot)).toBe(true)
  })

  test("a verified run is demoted when scratch cannot be removed or cleanup is unconfirmed", () => {
    const verified = {
      verdict: "verified-participating-permission-form-guard",
      green: true,
      blocked: false,
      reason: null,
      scenarioError: null,
      failedChecks: [] as string[],
      scratchConfirmed: true,
    }
    const removed = { removed: true, retained: false, error: null }
    expect(
      finalizeOutcome({
        ...verified,
        scratch: { removed: false, retained: true, error: "scratch-remove-failed" },
      }),
    ).toEqual({
      ok: false,
      green: false,
      blocked: false,
      verdict: "failed",
      reason: "scratch-remove-failed",
    })

    const unconfirmed = finalizeOutcome({ ...verified, scratchConfirmed: false, scratch: removed })
    expect(unconfirmed.green).toBe(false)
    expect(unconfirmed.verdict).toBe("failed")
    expect(unconfirmed.ok).toBe(false)

    const failedCheck = finalizeOutcome({
      ...verified,
      failedChecks: ["isolation.finalCleanup"],
      scratch: removed,
    })
    expect(failedCheck.green).toBe(false)
    expect(failedCheck.verdict).toBe("failed")

    expect(finalizeOutcome({ ...verified, scratch: removed })).toEqual({
      ok: true,
      green: true,
      blocked: false,
      verdict: "verified-participating-permission-form-guard",
      reason: null,
    })

    const blocked = finalizeOutcome({
      verdict: "blocked",
      green: false,
      blocked: true,
      reason: "global form wait was not observed",
      scenarioError: null,
      failedChecks: ["globalFormCoverage"],
      scratch: removed,
      scratchConfirmed: true,
    })
    expect(blocked.verdict).toBe("blocked")
    expect(blocked.blocked).toBe(true)
    expect(blocked.ok).toBe(false)
  })

  test("a report write failure never returns a green result or an existing report path", () => {
    expect(reportWriteFailure("/tmp/opencode/attempted.json")).toMatchObject({
      ok: false,
      green: false,
      blocked: false,
      verdict: "failed",
      reason: "report-write-failed",
      reportWritten: false,
      report: null,
      reportPath: null,
      attemptedReportPath: "/tmp/opencode/attempted.json",
      productionEligible: false,
      claimsWholeHostClear: false,
    })
    expect(reportWriteFailure(null)).toMatchObject({ reportPath: null, attemptedReportPath: null })
  })
})
