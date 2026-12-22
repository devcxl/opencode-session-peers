/**
 * The one artifact this probe is allowed to run.
 *
 * The parent built and checked this candidate. The probe re-checks the
 * absolute path, the SHA-256 and the version string before it starts a service,
 * because a stale or rebuilt binary would make every observation fact
 * unattributable.
 *
 * `build !== tuple support`: this artifact is not whitelisted for production.
 */

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { isAbsolute, resolve } from "node:path"

export const WATCH64_ARTIFACT = {
  absolutePath:
    "/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source/packages/cli/dist-watchdog-lifecycle-cf75a9a/cli-linux-x64/bin/opencode",
  sha256: "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
  versionOutput: "opencode v2.3.0-watchdog-lifecycle.1",
  version: "2.3.0-watchdog-lifecycle.1",
  channel: "watchdog-lifecycle",
} as const

export const CONFIRM_ENV = "WATCH64_PROBE_CONFIRM"
export const ARTIFACT_ENV = "WATCH64_OPENCODE_BIN"

/** Explicit confirmation is the only thing that can turn a plan into a serve. */
export function confirmationIssue(env: NodeJS.ProcessEnv): string | undefined {
  if (env[CONFIRM_ENV] !== "1") return `refusing to start an opencode service without ${CONFIRM_ENV}=1`
  return undefined
}

/** An override is allowed only as another absolute path to the same hashed bytes. */
export function artifactPathFrom(env: NodeJS.ProcessEnv): { readonly path: string } | { readonly issue: string } {
  const override = env[ARTIFACT_ENV]
  if (override !== undefined && override.length > 0) {
    if (!isAbsolute(override)) return { issue: `${ARTIFACT_ENV} must be an absolute path` }
    return { path: resolve(override) }
  }
  return { path: WATCH64_ARTIFACT.absolutePath }
}

/** `--version` prints one line; whitespace around it is not a version change. */
export function normalizeVersionOutput(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? ""
}

export function versionIssue(text: string): string | undefined {
  if (text === WATCH64_ARTIFACT.versionOutput) return undefined
  return `artifact version is ${JSON.stringify(text)}, expected ${JSON.stringify(WATCH64_ARTIFACT.versionOutput)}`
}

export function hashMatches(actual: string): boolean {
  return actual.toLowerCase() === WATCH64_ARTIFACT.sha256
}

export async function hashFile(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(path)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", reject)
    stream.on("end", () => resolve(hash.digest("hex")))
  })
}

/** The candidate embeds a non-stable channel, so its database is channel-suffixed. */
export function expectedDatabaseFilename(): string {
  return `opencode-${WATCH64_ARTIFACT.channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`
}
