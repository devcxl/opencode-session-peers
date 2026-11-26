/**
 * W10 research pin for the `.5` participating permission+form guard candidate.
 *
 * Source final snapshot: 91dd9b8. Build HEAD: 7d2456b. The binary is pinned and
 * independently hash/version checked; this module does not grant an env/CLI/model
 * override. The W10 real driver has not been run in this offline batch.
 */

export const FORM_GUARD_ARTIFACT_NOT_PINNED = "candidate-artifact-not-pinned"

export const FORM_GUARD_SOURCE_SNAPSHOT = "91dd9b8" as const
export const FORM_GUARD_BUILD_HEAD = "7d2456b" as const
export const FORM_GUARD_SOURCE_SNAPSHOTS = [FORM_GUARD_SOURCE_SNAPSHOT, FORM_GUARD_BUILD_HEAD] as const

export interface FormGuardArtifactPin {
  readonly absolutePath: string
  readonly sha256: string
  readonly versionOutput: string
  readonly version: string
  readonly channel: string
}

/** Parent-verified static pin for the `.5` candidate build. */
export const FORM_GUARD_ARTIFACT: FormGuardArtifactPin = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v5-w5/cli-linux-x64/bin/opencode",
  sha256: "6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801",
  versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.5",
  version: "2.3.0-watchdog-lifecycle-permission.5",
  channel: "watchdog-lifecycle-permission5",
} as const

/** Existing candidates used by the later W10 preflight, not by this scaffold. */
export const FORM_GUARD_PREVIOUS = {
  w9: {
    absolutePath:
      "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v4-w5/cli-linux-x64/bin/opencode",
    sha256: "b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831",
    versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.4",
    version: "2.3.0-watchdog-lifecycle-permission.4",
    channel: "watchdog-lifecycle-permission4",
  },
  w8: {
    absolutePath:
      "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode",
    sha256: "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
    versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.3",
    version: "2.3.0-watchdog-lifecycle-permission.3",
    channel: "watchdog-lifecycle-permission3",
  },
  frozen: {
    absolutePath:
      "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source/packages/cli/dist-watchdog-lifecycle-cf75a9a/cli-linux-x64/bin/opencode",
    sha256: "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
  },
} as const

export function candidateArtifactIssue(pin: FormGuardArtifactPin | null = FORM_GUARD_ARTIFACT): string | null {
  return pin === null ? FORM_GUARD_ARTIFACT_NOT_PINNED : null
}

/** Offline preflight: exact hash and version output only; no env/CLI override. */
export function artifactPinIssue(
  pin: FormGuardArtifactPin | null,
  observed: { readonly sha256: string; readonly versionOutput: string },
): string | null {
  if (pin === null) return FORM_GUARD_ARTIFACT_NOT_PINNED
  if (observed.sha256.toLowerCase() !== pin.sha256.toLowerCase()) return "artifact-hash-mismatch"
  if (observed.versionOutput !== pin.versionOutput) return "artifact-version-mismatch"
  return null
}
