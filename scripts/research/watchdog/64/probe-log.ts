/**
 * Reading the probe plugin's bounded lifecycle log.
 *
 * The log is written inside the scratch root and carries no prompt/payload
 * values. It survives a location eviction and a process restart, which is what
 * lets the harness prove that plugin setup/cleanup actually ran.
 */

import { readFileSync } from "node:fs"

export interface ProbeLogEntry {
  readonly at: number
  readonly kind: string
  readonly pluginID: string | null
  readonly directory: string | null
  readonly observationID: string | null
  readonly mode: string | null
  readonly sessionID: string | null
  readonly available: boolean | null
  readonly ok: boolean | null
  readonly observations: number | null
  readonly detail: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const optionalString = (value: unknown): string | null => (typeof value === "string" ? value : null)
const optionalBoolean = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null)
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null

export function parseProbeLogEntry(value: unknown): ProbeLogEntry | null {
  if (!isRecord(value)) return null
  const at = optionalNumber(value["at"])
  const kind = optionalString(value["kind"])
  if (at === null || kind === null) return null
  const snapshot = isRecord(value["snapshot"]) ? value["snapshot"] : undefined
  const error = value["error"]
  const errorDetail = isRecord(error)
    ? JSON.stringify(error).slice(0, 240)
    : optionalString(error)
  return {
    at,
    kind,
    pluginID: optionalString(value["pluginID"]),
    directory: optionalString(value["directory"]),
    observationID: optionalString(value["observationID"]),
    mode: optionalString(value["mode"]),
    sessionID: optionalString(value["sessionID"]),
    available: optionalBoolean(snapshot?.["available"]),
    ok: optionalBoolean(value["ok"]),
    observations: optionalNumber(value["observations"]),
    detail: optionalString(value["detail"]) ?? errorDetail,
  }
}

export function parseProbeLog(text: string): readonly ProbeLogEntry[] {
  const entries: ProbeLogEntry[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const entry = parseProbeLogEntry(parsed)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

export function readProbeLog(path: string): readonly ProbeLogEntry[] {
  try {
    return parseProbeLog(readFileSync(path, "utf8"))
  } catch {
    return []
  }
}

export async function waitForProbeLogEntry(
  path: string,
  predicate: (entry: ProbeLogEntry) => boolean,
  timeoutMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<ProbeLogEntry | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = readProbeLog(path).find(predicate)
    if (found !== undefined) return found
    if (Date.now() >= deadline) return undefined
    await sleep(100)
  }
}
