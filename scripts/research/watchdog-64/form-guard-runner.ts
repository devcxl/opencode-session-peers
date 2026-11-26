/**
 * W10 offline scaffold entry. It deliberately cannot start a host yet.
 *
 * The final `.5` binary has no parent-verified SHA. This program performs no
 * host discovery, no service start and no environment/CLI artifact override; it
 * returns `candidate-artifact-not-pinned` until a later pin instruction fills
 * `form-guard-artifact.ts` and the host driver.
 */

import {
  FORM_GUARD_ARTIFACT,
  FORM_GUARD_ARTIFACT_NOT_PINNED,
  FORM_GUARD_HOST_DRIVER_NOT_IMPLEMENTED,
  FORM_GUARD_PREVIOUS,
  FORM_GUARD_SOURCE_SNAPSHOTS,
  candidateArtifactIssue,
  type FormGuardArtifactPin,
} from "./form-guard-artifact.ts"

export const FORM_GUARD_PLANNED_STEPS = [
  "fresh scratch + single local-only .5 host; no runner/model/public prompt/generate/interrupt/steer",
  "private RPC hello; create a same-location research session; public session location check",
  "foreign public session read/admit must be unknown/not-research-session and have no guard row",
  "permission pending must block private guarded admission with wait-pending and no inbox/marker row",
  "form pending must be visible on the same session read and block guarded admission with wait-pending",
  "after form cancel, guarded admission is admitted and writes exactly one research user-queue row",
  "a new form pending must block promote, retaining inbox/marker/provenance in one DB snapshot",
  "after the new form cancel, promote must be exactly delivered/promoted=1; final DB message appears once",
  "global form pending is observed via public API if possible; otherwise report not-observed, never green",
  "strictly bind every response to its requested session and exact version-2 capability",
] as const

export const FORM_GUARD_NOT_IMPLEMENTED = [
  "host driver/scenario orchestration is gated on the future .5 artifact SHA pin",
  "public global-form creation has not been exercised; global coverage may be not-observed",
  "real runner/model startup after delivery commit and cross-process/multi-connection races are out of scope",
  "DB provenance/table shape must be revalidated against the final .5 build before a real run",
] as const

export interface FormGuardScaffoldStatus {
  readonly ok: false
  readonly blocked: true
  readonly reason: typeof FORM_GUARD_ARTIFACT_NOT_PINNED | typeof FORM_GUARD_HOST_DRIVER_NOT_IMPLEMENTED
  readonly artifactPinned: boolean
  readonly artifactPin: FormGuardArtifactPin | null
  readonly productionEligible: false
  readonly claimsWholeHostClear: false
  readonly sourceSnapshots: readonly string[]
  readonly plannedSteps: readonly string[]
  readonly notImplemented: readonly string[]
  readonly previousHashes: typeof FORM_GUARD_PREVIOUS
  readonly report: null
}

export function formGuardScaffoldStatus(
  pin: FormGuardArtifactPin | null = FORM_GUARD_ARTIFACT,
): FormGuardScaffoldStatus {
  const issue = candidateArtifactIssue(pin)
  return {
    ok: false,
    blocked: true,
    reason: issue === null ? FORM_GUARD_HOST_DRIVER_NOT_IMPLEMENTED : FORM_GUARD_ARTIFACT_NOT_PINNED,
    artifactPinned: issue === null,
    artifactPin: pin,
    productionEligible: false,
    claimsWholeHostClear: false,
    sourceSnapshots: FORM_GUARD_SOURCE_SNAPSHOTS,
    plannedSteps: FORM_GUARD_PLANNED_STEPS,
    notImplemented: FORM_GUARD_NOT_IMPLEMENTED,
    previousHashes: FORM_GUARD_PREVIOUS,
    report: null,
  }
}

if (import.meta.main) {
  const status = formGuardScaffoldStatus()
  console.log(JSON.stringify(status, null, 2))
  process.exitCode = 2
}
