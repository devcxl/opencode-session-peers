/** Private RPC and the one source-level candidate tuple this W1 harness may use. */
export const WATCH_RPC_ID = "session-peers.watchdog-64.watch-probe.v1"

/**
 * A literal, not a runtime echo. It is this research entry's only accepted
 * observation identity: the exact four-part appName/version/platform/arch
 * tuple. The actual candidate reports appName `cli`. Production
 * `VERIFIED_OBSERVATION_TUPLES` stays empty and no brand alias is accepted.
 */
export const W1_CANDIDATE_TUPLE = "cli/2.3.0-watchdog-lifecycle.1/linux/x64"

/**
 * The correction gate's tuple has no appName: `version/platform/arch`. This is
 * the same frozen candidate artifact, passed only to the source-level candidate
 * factory in the private probe entry. Production `VERIFIED_APP_TUPLES` remains
 * untouched.
 */
export const W5_CORRECTION_TUPLE = "2.3.0-watchdog-lifecycle.1/linux/x64"
