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
