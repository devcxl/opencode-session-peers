/**
 * Offline W10 report exclusivity and scratch finalization tests.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  exclusiveReportPath,
  finalizeScratch,
  writeReportExclusive,
} from "../scripts/research/watchdog-64/form-guard-report.ts"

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
})
