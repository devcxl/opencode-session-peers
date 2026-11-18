/**
 * Production recovery observations need their own verified runtime tuple.
 * Correction protocol evidence alone cannot authorize observation baselines.
 */
import type { HostRuntime } from "../host/runtime.ts"
import {
  collectRecoveryEvidence,
  type RecoveryEvidence,
  type RecoveryEvidenceSource,
} from "./recovery-evidence.ts"

// Exact appName/version/platform/architecture identities. Empty until the
// complete isolated recovery observation protocol is accepted.
const VERIFIED_OBSERVATION_TUPLES: readonly string[] = []

interface EvidencePortOptions {
  readonly runtime: HostRuntime
  readonly source: RecoveryEvidenceSource | undefined
  readonly now?: () => number
}

type EvidencePort = (input: {
  readonly sessionID: string
  readonly taskID: string
}) => Promise<RecoveryEvidence>

export function createRecoveryEvidencePort(options: EvidencePortOptions): EvidencePort | undefined {
  return build(options, VERIFIED_OBSERVATION_TUPLES)
}

/**
 * Source-level test/candidate harness only, like correctionGateWithVerifiedTuples.
 * No configuration, environment variable, model tool or RPC selects this factory.
 */
export function recoveryEvidencePortWithVerifiedTuples(
  verified: readonly string[],
): (options: EvidencePortOptions) => EvidencePort | undefined {
  const tuples = [...verified]
  return (options) => build(options, tuples)
}

function build(options: EvidencePortOptions, verified: readonly string[]): EvidencePort | undefined {
  const { runtime, source } = options
  if (
    source === undefined ||
    !verified.includes(`${runtime.appName}/${runtime.appVersion}/${runtime.platform}/${runtime.arch}`)
  ) return undefined

  return ({ sessionID }) => collectRecoveryEvidence(
    source,
    sessionID,
    options.now === undefined ? {} : { now: options.now },
  )
}
