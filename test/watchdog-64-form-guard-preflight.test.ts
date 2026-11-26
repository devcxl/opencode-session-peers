/**
 * Offline W10 preflight tests: no binary is executed before its hash matches.
 */

import { describe, expect, test } from "bun:test"

import {
  FORM_GUARD_ARTIFACT,
  FORM_GUARD_PREVIOUS,
} from "../scripts/research/watchdog-64/form-guard-artifact.ts"
import { formGuardPreflight } from "../scripts/research/watchdog-64/form-guard-preflight.ts"

const hashes = {
  candidate: FORM_GUARD_ARTIFACT.sha256,
  w9: FORM_GUARD_PREVIOUS.w9.sha256,
  w8: FORM_GUARD_PREVIOUS.w8.sha256,
  frozen: FORM_GUARD_PREVIOUS.frozen.sha256,
}

function deps(overrides: { candidate?: string; w9?: string; failHash?: boolean; candidateVersion?: string } = {}) {
  let execCalls = 0
  return {
    deps: {
      async hashFile(path: string) {
        if (overrides.failHash === true) throw new Error("missing")
        if (path === FORM_GUARD_ARTIFACT.absolutePath) return overrides.candidate ?? hashes.candidate
        if (path === FORM_GUARD_PREVIOUS.w9.absolutePath) return overrides.w9 ?? hashes.w9
        if (path === FORM_GUARD_PREVIOUS.w8.absolutePath) return hashes.w8
        if (path === FORM_GUARD_PREVIOUS.frozen.absolutePath) return hashes.frozen
        throw new Error("unknown")
      },
      execVersion(path: string) {
        execCalls += 1
        if (path === FORM_GUARD_ARTIFACT.absolutePath) return overrides.candidateVersion ?? FORM_GUARD_ARTIFACT.versionOutput
        if (path === FORM_GUARD_PREVIOUS.w9.absolutePath) return FORM_GUARD_PREVIOUS.w9.versionOutput
        if (path === FORM_GUARD_PREVIOUS.w8.absolutePath) return FORM_GUARD_PREVIOUS.w8.versionOutput
        throw new Error("unknown")
      },
    },
    execCalls: () => execCalls,
  }
}

describe("the W10 hash-before-exec preflight", () => {
  test("a candidate hash mismatch never executes --version", async () => {
    const fake = deps({ candidate: "0".repeat(64) })
    const result = await formGuardPreflight(FORM_GUARD_ARTIFACT, fake.deps)
    expect(result).toEqual({ ok: false, reason: "artifact-hash-mismatch" })
    expect(fake.execCalls()).toBe(0)
  })

  test("a previous hash mismatch or missing file never executes --version", async () => {
    const wrongPrevious = deps({ w9: "0".repeat(64) })
    expect(await formGuardPreflight(FORM_GUARD_ARTIFACT, wrongPrevious.deps)).toEqual({
      ok: false,
      reason: "previous-artifact-hash-mismatch",
    })
    expect(wrongPrevious.execCalls()).toBe(0)

    const missing = deps({ failHash: true })
    expect(await formGuardPreflight(FORM_GUARD_ARTIFACT, missing.deps)).toEqual({
      ok: false,
      reason: "artifact-unavailable",
    })
    expect(missing.execCalls()).toBe(0)
  })

  test("a version mismatch is blocked after the hash check", async () => {
    const fake = deps({ candidateVersion: "opencode v2.3.0-watchdog-lifecycle-permission.4" })
    expect(await formGuardPreflight(FORM_GUARD_ARTIFACT, fake.deps)).toEqual({
      ok: false,
      reason: "artifact-version-mismatch",
    })
    expect(fake.execCalls()).toBe(3)
  })

  test("no pin never executes --version", async () => {
    const fake = deps()
    expect(await formGuardPreflight(null, fake.deps)).toEqual({
      ok: false,
      reason: "candidate-artifact-not-pinned",
    })
    expect(fake.execCalls()).toBe(0)
  })

  test("matching hashes allow one version preflight per pinned artifact", async () => {
    const fake = deps()
    const result = await formGuardPreflight(FORM_GUARD_ARTIFACT, fake.deps)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.versionOutput).toBe(FORM_GUARD_ARTIFACT.versionOutput)
    expect(fake.execCalls()).toBe(3)
  })
})
