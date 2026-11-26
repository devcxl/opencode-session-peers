/**
 * W10 preflight: hash every fixed artifact before executing --version. A hash
 * mismatch, missing file or absent pin never executes the candidate.
 */

import { execFileSync } from "node:child_process"

import { versionEnvironment } from "./environment.ts"
import { hashFile as defaultHashFile, hashMatches } from "./guarded-admission-artifact.ts"
import {
  FORM_GUARD_ARTIFACT,
  FORM_GUARD_PREVIOUS,
  artifactPinIssue,
  candidateArtifactIssue,
  type FormGuardArtifactPin,
} from "./form-guard-artifact.ts"

export interface FormGuardPreflightDeps {
  readonly hashFile: (path: string) => Promise<string>
  readonly execVersion: (path: string) => string
}

export interface FormGuardPreflightOk {
  readonly ok: true
  readonly candidateHash: string
  readonly previousW9Hash: string
  readonly previousW8Hash: string
  readonly frozenHash: string
  readonly versionOutput: string
  readonly previousW9VersionOutput: string
  readonly previousW8VersionOutput: string
}

export interface FormGuardPreflightBlocked {
  readonly ok: false
  readonly reason: string
}

export type FormGuardPreflightResult = FormGuardPreflightOk | FormGuardPreflightBlocked

const defaults: FormGuardPreflightDeps = {
  hashFile: defaultHashFile,
  execVersion: (path) =>
    execFileSync(path, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
}

const normalizeVersion = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? ""

export async function formGuardPreflight(
  pin: FormGuardArtifactPin | null = FORM_GUARD_ARTIFACT,
  deps: FormGuardPreflightDeps = defaults,
): Promise<FormGuardPreflightResult> {
  const missing = candidateArtifactIssue(pin)
  if (missing !== null) return { ok: false, reason: missing }
  let candidateHash: string
  let previousW9Hash: string
  let previousW8Hash: string
  let frozenHash: string
  try {
    candidateHash = await deps.hashFile(pin!.absolutePath)
    previousW9Hash = await deps.hashFile(FORM_GUARD_PREVIOUS.w9.absolutePath)
    previousW8Hash = await deps.hashFile(FORM_GUARD_PREVIOUS.w8.absolutePath)
    frozenHash = await deps.hashFile(FORM_GUARD_PREVIOUS.frozen.absolutePath)
  } catch {
    return { ok: false, reason: "artifact-unavailable" }
  }
  if (!hashMatches(candidateHash, pin!.sha256)) return { ok: false, reason: "artifact-hash-mismatch" }
  if (
    previousW9Hash !== FORM_GUARD_PREVIOUS.w9.sha256 ||
    previousW8Hash !== FORM_GUARD_PREVIOUS.w8.sha256 ||
    frozenHash !== FORM_GUARD_PREVIOUS.frozen.sha256
  ) {
    return { ok: false, reason: "previous-artifact-hash-mismatch" }
  }
  let versionOutput: string
  let previousW9VersionOutput: string
  let previousW8VersionOutput: string
  try {
    versionOutput = normalizeVersion(deps.execVersion(pin!.absolutePath))
    previousW9VersionOutput = normalizeVersion(deps.execVersion(FORM_GUARD_PREVIOUS.w9.absolutePath))
    previousW8VersionOutput = normalizeVersion(deps.execVersion(FORM_GUARD_PREVIOUS.w8.absolutePath))
  } catch {
    return { ok: false, reason: "artifact-version-unavailable" }
  }
  const issue = artifactPinIssue(pin, { sha256: candidateHash, versionOutput })
  if (issue !== null) return { ok: false, reason: issue }
  if (previousW9VersionOutput !== FORM_GUARD_PREVIOUS.w9.versionOutput) {
    return { ok: false, reason: "previous-artifact-version-mismatch" }
  }
  if (previousW8VersionOutput !== FORM_GUARD_PREVIOUS.w8.versionOutput) {
    return { ok: false, reason: "previous-artifact-version-mismatch" }
  }
  return {
    ok: true,
    candidateHash,
    previousW9Hash,
    previousW8Hash,
    frozenHash,
    versionOutput,
    previousW9VersionOutput,
    previousW8VersionOutput,
  }
}
