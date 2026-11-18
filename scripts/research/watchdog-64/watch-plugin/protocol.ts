/** Private RPC and the one source-level candidate tuple this W1 harness may use. */
export const WATCH_RPC_ID = "session-peers.watchdog-64.watch-probe.v1"

/**
 * A literal, not a runtime echo. It is this research entry's only accepted
 * observation identity: the exact four-part appName/version/platform/arch
 * tuple. The actual candidate reports appName `cli`. Production
 * `VERIFIED_OBSERVATION_TUPLES` stays empty and no brand alias is accepted.
 */
export const W1_CANDIDATE_TUPLE = "cli/2.3.0-watchdog-lifecycle.1/linux/x64"
