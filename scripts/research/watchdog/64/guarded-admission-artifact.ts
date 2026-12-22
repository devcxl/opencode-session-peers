/**
 * Independent W9 research pin for the `.4` candidate that exposes the private
 * permission-wait guard seam. It does not replace or modify the W1–W8 pins.
 */

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"

export const GUARDED_ADMISSION_ARTIFACT = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v4-w5/cli-linux-x64/bin/opencode",
  sha256: "b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831",
  versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.4",
  version: "2.3.0-watchdog-lifecycle-permission.4",
  channel: "watchdog-lifecycle-permission4",
} as const

/** The previous candidate, used only as a missing-seam negative. */
export const GUARDED_ADMISSION_PREVIOUS = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode",
  sha256: "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
  versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.3",
  version: "2.3.0-watchdog-lifecycle-permission.3",
  channel: "watchdog-lifecycle-permission3",
} as const

/** The original frozen lifecycle artifact: hash checked, never started here. */
export const GUARDED_ADMISSION_FROZEN = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source/packages/cli/dist-watchdog-lifecycle-cf75a9a/cli-linux-x64/bin/opencode",
  sha256: "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
} as const

export function versionIssue(text: string, expected: string): string | undefined {
  return text === expected
    ? undefined
    : `artifact version is ${JSON.stringify(text)}, expected ${JSON.stringify(expected)}`
}

export function hashMatches(actual: string, expected: string): boolean {
  return actual.toLowerCase() === expected
}

export async function hashFile(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(path)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolve(hash.digest("hex")))
    stream.on("error", reject)
  })
}
