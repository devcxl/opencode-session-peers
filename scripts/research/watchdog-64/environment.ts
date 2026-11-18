/**
 * The environment a throwaway probe instance is allowed to see.
 *
 * This is an allowlist, not a filtered copy: no `OPENCODE_*`, no provider
 * credentials, no watch-state override, no user project paths. The four XDG
 * directories, HOME and TMPDIR all live under the fresh scratch root.
 */

import { isAbsolute, join, resolve } from "node:path"

export const PROBE_LOG_ENV = "WATCH64_PROBE_LOG"
export const SCENARIOS_ENV = "WATCH64_PROBE_SCENARIOS"
export const KEEP_SCRATCH_ENV = "WATCH64_KEEP_SCRATCH"

export const SCENARIOS = ["core", "journal", "typed"] as const
export type ScenarioName = (typeof SCENARIOS)[number]

/** Scenario groups. `core` is the zero-prompt default; `journal` adds inbox ops. */
export function scenariosFromValue(value: string | undefined): ReadonlySet<ScenarioName> {
  if (value === undefined || value.length === 0 || value === "core") return new Set<ScenarioName>(["core"])
  if (value === "all") return new Set<ScenarioName>(SCENARIOS)
  if (value === "journal") return new Set<ScenarioName>(["journal"])
  if (value === "typed") return new Set<ScenarioName>(["typed"])
  throw new Error(`${SCENARIOS_ENV} must be core, journal, typed or all`)
}

/**
 * Only these variables survive. `instanceEnvironment` then drops every
 * `OPENCODE*` key again and adds the scratch XDG paths and a throwaway password;
 * this function is the outer gate the tests pin.
 */
export function probeBaseEnvironment(source: NodeJS.ProcessEnv, scratchRoot: string): NodeJS.ProcessEnv {
  const root = resolve(scratchRoot)
  if (!isAbsolute(root)) throw new Error("the scratch root must be absolute")
  return {
    PATH: source["PATH"] ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    LANG: source["LANG"] ?? "C.UTF-8",
    LC_ALL: source["LC_ALL"] ?? "C.UTF-8",
    TZ: source["TZ"] ?? "UTC",
  }
}

/**
 * The environment for the `--version` preflight.
 *
 * `--version` needs no HOME, XDG directory, provider credential or host config.
 * Keeping the inherited environment out also prevents an `OPENCODE_*` value
 * from selecting a host config branch before the isolation checks run.
 */
export function versionEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: source["PATH"] ?? "/usr/bin:/bin",
    LANG: source["LANG"] ?? "C.UTF-8",
    LC_ALL: source["LC_ALL"] ?? "C.UTF-8",
    TZ: source["TZ"] ?? "UTC",
  }
}

export function probeEnvironment(
  source: NodeJS.ProcessEnv,
  scratchRoot: string,
  probeLog: string,
): NodeJS.ProcessEnv {
  return { ...probeBaseEnvironment(source, scratchRoot), [PROBE_LOG_ENV]: probeLog }
}
