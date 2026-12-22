/**
 * Research-only pin for the separate .3 candidate that exposes the permission
 * observation API. This file does not replace or modify the W1–W7 artifact pin
 * in `artifact.ts`; the original frozen lifecycle hash is checked separately.
 */

export const PERMISSION_READ_ARTIFACT = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode",
  sha256: "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
  versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.3",
  version: "2.3.0-watchdog-lifecycle-permission.3",
  channel: "watchdog-lifecycle-permission3",
} as const

/** The original frozen lifecycle artifact checked before and after W8. */
export const FROZEN_LIFECYCLE_SHA256 = "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203"

export function permissionVersionIssue(text: string): string | undefined {
  if (text === PERMISSION_READ_ARTIFACT.versionOutput) return undefined
  return `permission artifact version is ${JSON.stringify(text)}, expected ${JSON.stringify(PERMISSION_READ_ARTIFACT.versionOutput)}`
}

export function permissionHashMatches(actual: string): boolean {
  return actual.toLowerCase() === PERMISSION_READ_ARTIFACT.sha256
}
