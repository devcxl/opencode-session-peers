/**
 * W5 isolated real-turn probe: a running business turn beside the watchdog.
 *
 * The private watch plugin is the same actual-host/actual-modules composition
 * as W1–W4. The harness starts the ordinary target turns through the committed
 * scripted stub provider (`scripts/harness/stub`), not a remote model. The
 * watchdog's open/read/enroll/pause/end operations never start, steer or
 * interrupt a turn; an eligible authorized correction can start a new target
 * turn through the host's `queue` delivery only, and W5 measures exactly that.
 *
 * What this lane checks, with the measured outcome in the current artifact:
 *
 *   A. intended: a held target turn stays running across a supervision pause
 *      while the watcher stop proof remains independent and valid; measured:
 *      yes, and resume-monitoring is refused on actual host
 *      execution-not-idle evidence until the turn ends.
 *   B. intended: a fault-controlled wrapper parks a real
 *      `CorrectionDeliveryPort.send` before its real host call, the bounded
 *      drain times out without proof, and release plus the real receipt
 *      eventually allow a paused retry to quiesce; measured: yes, with the
 *      wrapper delay explicitly injected.
 *   C. intended: a fresh real limited-correction task reaches the cumulative
 *      three-attempt cap without replay; measured: yes. The separate
 *      post-resume correction check is measured against the real observer: it
 *      is allowed to pass only when a real second reservation/send/receipt/
 *      recovery appears; in the current artifact it did not within the bounded
 *      wait, so the run records a blocker instead of a pass.
 *   D. intended: ledger/view phases and host execution states are recorded as
 *      facts; measured: yes.
 *   E. intended: real child-session shell permission and question form are
 *      pending at pause time and fresh resume evidence refuses; measured:
 *      permission-pending for the shell permission, execution-not-idle for the
 *      question form (the running turn precedes the form check).
 *
 * The injected delivery hold is labeled as injected. It is not presented as a
 * slow host adapter or as the provider hold in A.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog/64/run-running-probe.ts
 */

import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createClient, type SessionInfo } from "../../../harness/client.ts"
import { readLiveService, MISSING } from "../../../harness/isolation.ts"
import { prepareScratch, sleep, startInstance, type InstanceHandle } from "../../../harness/instance.ts"
import { candidateLayout } from "../61/candidate-layout.ts"
import {
  defaultScratchRoot,
  serviceJsonPath,
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
} from "../../../harness/paths.ts"
import {
  STUB_HELD_TEXT,
  STUB_HOLD_DIRECTIVE,
  STUB_TOOL_DIRECTIVE,
  startStubModel,
  type StubHandle,
} from "../../../harness/stub/model-server.ts"
import {
  WATCH64_ARTIFACT,
  artifactPathFrom,
  confirmationIssue,
  hashFile,
  hashMatches,
  normalizeVersionOutput,
  versionIssue,
} from "./artifact.ts"
import { Checks } from "./checks.ts"
import { InstanceLedger, stopOrThrow } from "./cleanup.ts"
import { verifiedCoverage, type CoverageClaim, type CoverageGroup } from "./coverage.ts"
import { probeEnvironment, versionEnvironment } from "./environment.ts"
import {
  createHostApi,
  type FormDetailWithFields,
  type HostApi,
  type PermissionRef,
} from "./host-api.ts"
import {
  captureRecoveryFacts,
  captureRuntimeFacts,
  type RecoveryFacts,
  type SafeRuntimeFacts,
  type SafeSnapshotSummary,
} from "./safe-facts.ts"
import { createWatchRpc, type WatchRpc } from "./watch-rpc.ts"
import {
  attemptClosure,
  evaluateResumeAttempt,
  stopStubHandle,
  type ResumeFacts,
  type StubStopFacts,
} from "./running-facts.ts"
import { W5_CORRECTION_TUPLE } from "./watch-plugin/protocol.ts"
import { redactNonces } from "./wait-facts.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const TURN_TIMEOUT_MS = 20_000
const POLL_MS = 100
const DEPLOYMENT = "single-host-same-location" as const
const W5_GOAL = "W5 running-turn probe"
const W5_MODEL = { providerID: STUB_PROVIDER_ID, id: STUB_MODEL_ID } as const
const W5_WATCH_OPTIONS = {
  idleMs: 1_200,
  runningSilentMs: 30_000,
  waitOverdueMs: 60_000,
  tickMs: 200,
} as const
/**
 * Private research timing fixture: the production config's five-minute minimum
 * observation would make a three-attempt real-turn probe take tens of minutes.
 * The cap and every safety gate stay unchanged; the report labels this fixture.
 */
const W5_RESEARCH_POLICY = { observationMs: 1_200, windowMs: 60_000 } as const
/**
 * The probe's own project config. `permissions` is the host's native ruleset
 * form. The runner records whether the prompt actually came from this config
 * or needed the public session ruleset as a fallback.
 */
const W5_PERMISSION_RULE = { action: "shell", resource: "*", effect: "ask" } as const
const W5_QUESTION_RULE = { action: "question", resource: "*", effect: "ask" } as const
const W5_PROJECT_SETTINGS = { permissions: [W5_PERMISSION_RULE, W5_QUESTION_RULE] } as const

const confirmation = confirmationIssue(process.env)
if (confirmation !== undefined) {
  console.error(confirmation)
  process.exit(2)
}

const artifactChoice = artifactPathFrom(process.env)
if ("issue" in artifactChoice) {
  console.error(artifactChoice.issue)
  process.exit(2)
}
const artifactPath = artifactChoice.path
const artifactHash = await hashFile(artifactPath)
if (!hashMatches(artifactHash)) {
  console.error(`artifact sha256 ${artifactHash} does not match ${WATCH64_ARTIFACT.sha256}`)
  process.exit(2)
}
let versionOutput = ""
try {
  versionOutput = normalizeVersionOutput(
    (await import("node:child_process")).execFileSync(artifactPath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
  )
} catch (error) {
  console.error(`artifact --version failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
const versionProblem = versionIssue(versionOutput)
if (versionProblem !== undefined) {
  console.error(versionProblem)
  process.exit(2)
}

const checks = new Checks()
const claims: readonly CoverageClaim[] = [
  {
    name: "actual host + actual modules private composition",
    group: "watch",
    prefixes: ["hello.", "enroll."],
    requires: ["hello.ok", "enroll.ok", "hello.appName", "hello.appVersion"],
  },
  {
    name: "held business turn survives supervision pause without interrupt",
    group: "watch",
    prefixes: ["business."],
    requires: [
      "business.runningBeforePause",
      "business.pauseStopQuiesced",
      "business.stillRunningAfterPause",
      "business.noWatchdogPrompt",
      "business.resumeRefusedWhileRunning",
      "business.releasedCompleted",
    ],
  },
  {
    name: "watcher stop proof is independent and bound",
    group: "watch",
    prefixes: ["stop."],
    requires: ["stop.barrierStored", "stop.drained", "stop.notTimedOut", "stop.quiesced", "stop.binding"],
  },
  {
    name: "injected delivery hold times out without proof and settles after release",
    group: "watch",
    prefixes: ["delivery."],
    requires: [
      "delivery.heldInFlight",
      "delivery.actualPortCallsWhileHeld",
      "delivery.actualPortCallsAfterRelease",
      "delivery.attemptClosed",
      "delivery.timeout",
      "delivery.noProof",
      "delivery.noForcedTakeover",
      "delivery.acceptedRecorded",
      "delivery.receiptRefusedPermit",
      "delivery.openAfterReceipt",
      "delivery.proofAfterReceipt",
    ],
  },
  {
    name: "real bounded correction reaches the three-attempt cap without replay",
    group: "watch",
    prefixes: ["correction.fresh."],
    requires: [
      "correction.fresh.attempt1",
      "correction.fresh.attempt2",
      "correction.fresh.attempt3",
      "correction.fresh.capLimit",
      "correction.fresh.cap",
      "correction.fresh.noReplaySends",
      "correction.fresh.noReplayPrompts",
      "correction.fresh.viewLimit",
      "correction.fresh.viewStop",
    ],
  },
  {
    name: "post-resume correction re-baselines after the generation change",
    group: "watch",
    prefixes: ["correction.resume."],
    requires: ["correction.resume.attempt2"],
  },
  {
    name: "real child permission and form pending block resume, not the pause",
    group: "watch",
    prefixes: ["child."],
    requires: [
      "child.permissionPending",
      "child.permissionRecoveryRefused",
      "child.pauseHeld",
      "child.pauseNotStopped",
      "child.clearKeepsPause",
      "child.formPending",
      "child.formRecoveryRefused",
      "child.formClearKeepsPause",
    ],
  },
  {
    name: "live service registry untouched",
    group: "isolation",
    prefixes: ["isolation."],
    requires: ["isolation.liveServiceUntouched", "isolation.allServersStopped", "isolation.stubStopped"],
  },
]
const notCovered = [
  "a genuinely slow host adapter call held across pause: scenario B injects a delay in the private wrapper before the real CorrectionDeliveryPort.send, so the timeout is real for the stop coordinator but the slowness is injected",
  "provider retry and execution starting/suspended states: no provider failure or stream retry was induced",
  "a stale-generation receipt crossing a real recovery: the recovery gate requires no open attempt, so an unreceipted attempt cannot legitimately cross a generation change",
  "transfer-only owner-change semantics: W5 uses only same-activation resume-monitoring; whether a previously active watch stays active or becomes paused after transfer-only is under independent spec review and is not claimed either way",
  "a new observer instance starting after recovery for an existing session: not instantiated or measured in W5; the source suggests the same lifecycle-coverage gap, but that case is code inference only",
  "limited derived-grant revoke, cross-owner host paths, grandchild/sibling matrix and the real held-stop race",
  "production entry, production tuple/whitelist support and full #64 recovery",
]

const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-running-"))
const layout = candidateLayout(scratchRoot, "running", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, {
  plugins: [
    {
      package: WATCH_PLUGIN_DIR,
      options: { watch: W5_WATCH_OPTIONS, researchPolicy: W5_RESEARCH_POLICY },
    },
  ],
  projectSettings: W5_PROJECT_SETTINGS,
  stub: true,
})
const probeLogPath = join(layout.root, "running-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

type TaskFacts = NonNullable<TurnSnapshot["task"]>

interface TurnSnapshot {
  readonly available: boolean
  readonly task: {
    readonly taskID: string
    readonly targetSessionID: string
    readonly mode: string
    readonly watchState: string
    readonly taskState: string
    readonly version: number
    readonly generation: number
    readonly ownership: string
    readonly participation: string
    readonly attemptsUsed: number
    readonly attemptsLimit: number
    readonly pauseKind: string | null
  } | null
  readonly observation: {
    readonly state: string
    readonly reason: string | null
    readonly trusted: boolean
    readonly waitsPartial: boolean
    readonly waits: readonly { readonly source: string; readonly status: string }[]
  } | null
  readonly stop: {
    readonly available: boolean
    readonly state: string | null
    readonly boundToThisActivation: boolean
    readonly startedAt: number | null
    readonly closedAt: number | null
    readonly inFlightAtStop: number | null
    readonly openAttemptCount: number | null
  } | null
  readonly attempts: readonly {
    readonly ordinal: number
    readonly phase: string
    readonly claimedGeneration: number | null
    readonly receiptPermitAt: number | null
    readonly receiptRefusalReason: string | null
    readonly recoveredAt: number | null
    readonly closedAt: number | null
    readonly stopReason: string | null
  }[] | null
  /** Authoritative snapshot decision from the private probe. */
  readonly open: boolean | null
  readonly grant: {
    readonly state: string
    readonly version: number
    readonly generation: number
    readonly mode: string
  } | null
  readonly gate: {
    readonly eligible: boolean
    readonly stopReason: string | null
    readonly missingEvidence: string | null
    readonly gates: readonly { readonly gate: string; readonly ok: boolean; readonly observed: string | null }[]
  } | null
  readonly view: {
    readonly attempts: { readonly used: number; readonly limit: number }
    readonly correction: {
      readonly actual: string
      readonly phase: string
      readonly attempts: { readonly used: number; readonly limit: number }
      readonly stop: { readonly reason: string } | null
      readonly history: readonly { readonly ordinal: number; readonly phase: string }[]
    } | null
  } | null
  readonly host: SafeSnapshotSummary | null
}

interface ClosedPause {
  readonly ok: boolean
  readonly stop: {
    readonly barrier: string
    readonly drained: boolean
    readonly timedOut: boolean
    readonly quiesced: boolean
    readonly reason: string | null
  } | null
  readonly task: TurnSnapshot["task"]
}

const scenarios: Record<string, unknown> = {}
const nonces = new Set<string>()
let instance: InstanceHandle | undefined
let stub: StubHandle | undefined
let stubStop: StubStopFacts = { attempted: false, stopped: false, observed: "not started" }
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let client: ReturnType<typeof createClient> | undefined
let runtimeFacts: SafeRuntimeFacts | null = null
let scenarioError: string | null = null
let blocker: {
  readonly code: string
  readonly message: string
  readonly sources: readonly string[]
  readonly reproduction: Readonly<Record<string, unknown>>
} | null = null
let runningCompleted = false
let activationID = ""
const projectA = layout.projectA
const permissionSources: Record<string, string> = {}

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} is not an object`)
  return value as Record<string, unknown>
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const string = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} is not a non-empty string`)
  return value
}
const number = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} is not a non-negative safe integer`)
  return value
}
const bool = (value: unknown, label: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${label} is not a boolean`)
  return value
}
const nullableString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null
const nullableNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

function captureTask(value: unknown): TurnSnapshot["task"] {
  if (!isRecord(value)) return null
  const attempts = isRecord(value["attempts"]) ? value["attempts"] : null
  return {
    taskID: string(value["taskID"], "task.taskID"),
    targetSessionID: string(value["targetSessionID"], "task.targetSessionID"),
    mode: string(value["mode"], "task.mode"),
    watchState: string(value["watchState"], "task.watchState"),
    taskState: string(value["taskState"], "task.taskState"),
    version: number(value["version"], "task.version"),
    generation: number(value["generation"], "task.generation"),
    ownership: string(value["ownership"], "task.ownership"),
    participation: string(value["participation"], "task.participation"),
    attemptsUsed: attempts === null ? 0 : number(attempts["used"], "task.attempts.used"),
    attemptsLimit: attempts === null ? 0 : number(attempts["limit"], "task.attempts.limit"),
    pauseKind: nullableString(isRecord(value["pause"]) ? value["pause"]["kind"] : null),
  }
}

function captureTurnState(raw: unknown): TurnSnapshot {
  const response = record(raw, "turnState")
  if (response["available"] !== true) {
    return {
      available: false,
      task: null,
      observation: null,
      stop: null,
      attempts: null,
      open: null,
      grant: null,
      gate: null,
      view: null,
      host: null,
    }
  }
  const task = captureTask(response["task"])
  const observationRaw = isRecord(response["observation"]) ? response["observation"] : null
  const waitsRaw = observationRaw !== null && Array.isArray(observationRaw["waits"]) ? observationRaw["waits"] : []
  const observation =
    observationRaw === null
      ? null
      : {
          state: string(observationRaw["state"], "observation.state"),
          reason: nullableString(observationRaw["reason"]),
          trusted: bool(observationRaw["trusted"], "observation.trusted"),
          waitsPartial: bool(observationRaw["waitsPartial"], "observation.waitsPartial"),
          waits: waitsRaw.map((wait) => {
            const entry = record(wait, "observation.wait")
            return {
              source: string(entry["source"], "observation.wait.source"),
              status: string(entry["status"], "observation.wait.status"),
            }
          }),
        }
  const stopRaw = isRecord(response["stop"]) ? response["stop"] : null
  const stop =
    stopRaw === null
      ? null
      : {
          available: bool(stopRaw["available"], "stop.available"),
          state: nullableString(stopRaw["state"]),
          boundToThisActivation: nullableString(stopRaw["ownerActivation"]) === activationID,
          startedAt: nullableNumber(stopRaw["startedAt"]),
          closedAt: nullableNumber(stopRaw["closedAt"]),
          inFlightAtStop: nullableNumber(stopRaw["inFlightAtStop"]),
          openAttemptCount: nullableNumber(stopRaw["openAttemptCount"]),
        }
  const attemptsRaw = Array.isArray(response["attempts"]) ? response["attempts"] : null
  const attempts =
    attemptsRaw === null
      ? null
      : attemptsRaw.map((attempt) => {
          const entry = record(attempt, "attempt")
          return {
            ordinal: number(entry["ordinal"], "attempt.ordinal"),
            phase: string(entry["phase"], "attempt.phase"),
            claimedGeneration: nullableNumber(entry["claimedGeneration"]),
            receiptPermitAt: nullableNumber(entry["receiptPermitAt"]),
            receiptRefusalReason: nullableString(entry["receiptRefusalReason"]),
            recoveredAt: nullableNumber(entry["recoveredAt"]),
            closedAt: nullableNumber(entry["closedAt"]),
            stopReason: nullableString(entry["stopReason"]),
          }
        })
  const open = typeof response["open"] === "boolean" ? response["open"] : null
  const grantRaw = isRecord(response["grant"]) ? response["grant"] : null
  const grant =
    grantRaw === null
      ? null
      : {
          state: string(grantRaw["state"], "grant.state"),
          version: number(grantRaw["version"], "grant.version"),
          generation: number(grantRaw["generation"], "grant.generation"),
          mode: string(grantRaw["mode"], "grant.mode"),
        }
  const gateRaw = isRecord(response["gate"]) ? response["gate"] : null
  const gate =
    gateRaw === null
      ? null
      : {
          eligible: gateRaw["eligible"] === true,
          stopReason: nullableString(gateRaw["stopReason"]),
          missingEvidence: nullableString(gateRaw["missingEvidence"]),
          gates: Array.isArray(gateRaw["gates"])
            ? gateRaw["gates"].map((entry) => {
                const item = record(entry, "gate")
                return {
                  gate: string(item["gate"], "gate.gate"),
                  ok: bool(item["ok"], "gate.ok"),
                  observed: nullableString(item["observed"]),
                }
              })
            : [],
        }
  const viewRaw = isRecord(response["view"]) ? response["view"] : null
  const view =
    viewRaw === null
      ? null
      : (() => {
          const correction = isRecord(viewRaw["correction"]) ? viewRaw["correction"] : null
          const attempts = isRecord(viewRaw["attempts"]) ? viewRaw["attempts"] : null
          const correctionAttempts =
            correction !== null && isRecord(correction["attempts"]) ? correction["attempts"] : null
          return {
            attempts: {
              used: attempts === null ? 0 : number(attempts["used"], "view.attempts.used"),
              limit: attempts === null ? 0 : number(attempts["limit"], "view.attempts.limit"),
            },
            correction:
              correction === null
                ? null
                : {
                    actual: string(correction["actual"], "view.correction.actual"),
                    phase: string(correction["phase"], "view.correction.phase"),
                    attempts: {
                      used:
                        correctionAttempts === null
                          ? 0
                          : number(correctionAttempts["used"], "view.correction.attempts.used"),
                      limit:
                        correctionAttempts === null
                          ? 0
                          : number(correctionAttempts["limit"], "view.correction.attempts.limit"),
                    },
                    stop:
                      isRecord(correction["stop"]) && typeof correction["stop"]["reason"] === "string"
                        ? { reason: correction["stop"]["reason"] as string }
                        : null,
                    history: Array.isArray(correction["history"])
                      ? correction["history"].map((entry) => {
                          const item = record(entry, "view.history")
                          return {
                            ordinal: number(item["ordinal"], "view.history.ordinal"),
                            phase: string(item["phase"], "view.history.phase"),
                          }
                        })
                      : [],
                  },
          }
        })()
  const hostRaw = response["host"]
  const host =
    hostRaw === null || hostRaw === undefined
      ? null
      : captureHost(hostRaw)
  return { available: true, task, observation, stop, attempts, open, grant, gate, view, host }
}

function captureHost(value: unknown): SafeSnapshotSummary {
  const source = record(value, "host")
  const execution = isRecord(source["execution"]) ? source["execution"] : null
  return {
    kind: string(source["kind"], "host.kind") as SafeSnapshotSummary["kind"],
    reason: nullableString(source["reason"]),
    requestedSessionID: nullableString(source["requestedSessionID"]),
    sessionID: nullableString(source["sessionID"]),
    directory: nullableString(source["directory"]),
    contractVersion: nullableNumber(source["contractVersion"]),
    boot: nullableString(source["boot"]),
    incarnation: nullableString(source["incarnation"]),
    revision: nullableNumber(source["revision"]),
    inboxCursor: nullableNumber(source["inboxCursor"]),
    inboxOrdinal: nullableNumber(source["inboxOrdinal"]),
    observedAt: nullableNumber(source["observedAt"]),
    execution:
      execution === null
        ? null
        : {
            state: nullableString(execution["state"]),
            claimed: typeof execution["claimed"] === "boolean" ? execution["claimed"] : null,
            lastBusyAt: nullableNumber(execution["lastBusyAt"]),
            lastIdleAt: nullableNumber(execution["lastIdleAt"]),
            outcome: nullableString(execution["outcome"]),
          },
    coverage: null,
    formsCount: nullableNumber(source["formsCount"]),
    retryPresent: typeof source["retryPresent"] === "boolean" ? source["retryPresent"] : null,
    inboxCount: nullableNumber(source["inboxCount"]),
  }
}

async function turnState(sessionID: string, taskID: string): Promise<TurnSnapshot> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  return captureTurnState(await rpc.call("turnState", { sessionID, taskID }))
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = TURN_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (done(last)) return last
    } catch (error) {
      lastError = error
    }
    await sleep(POLL_MS)
  }
  throw new Error(
    `${label} did not become true within ${timeoutMs} ms${lastError === undefined ? "" : ` (last error: ${String(lastError)})`}`,
  )
}

function findWait(snapshot: TurnSnapshot, source: string, status: string): boolean {
  return snapshot.observation?.waits.some((wait) => wait.source === source && wait.status === status) === true
}

async function createRoot(title: string): Promise<SessionInfo> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  return await client.createSession({ directory: projectA, title, model: W5_MODEL })
}

async function createChild(parentID: string, title: string): Promise<{ readonly id: string; readonly parentID: string | null }> {
  if (api === undefined) throw new Error("the W5 harness is not started")
  return await api.createSession({ parentID, title, model: W5_MODEL })
}

async function enroll(sessionID: string, requestID: string): Promise<TaskFacts> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: sessionID,
      targetSessionID: sessionID,
      requestID,
      goal: W5_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const outcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal(`enroll.${requestID}.ok`, outcome["ok"], true)
  const task = captureTask(outcome["task"])
  if (task === null) throw new Error(`${requestID}: enroll returned no task`)
  checks.equal(`enroll.${requestID}.state`, task.watchState, "active")
  checks.add("enroll.ok", true, requestID)
  return task
}

async function grant(
  sessionID: string,
  taskID: string,
  expectedVersion: number,
  label: string,
): Promise<TaskFacts> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  const prepared = record(
    await rpc.call("grant", {
      operation: "prepare",
      sessionID,
      taskID,
      expectedVersion,
      deployment: DEPLOYMENT,
    }),
    "grant.prepare",
  )
  checks.equal(`grant.${label}.prepare`, prepared["grantOk"], true)
  const challenge = string(prepared["challenge"], "grant.challenge")
  const termsDigest = string(prepared["termsDigest"], "grant.termsDigest")
  const challengeVersion = number(prepared["expectedVersion"], "grant.expectedVersion")
  const challengeGeneration = number(prepared["challengeGeneration"], "grant.generation")
  nonces.add(challenge)
  const confirmed = record(
    await rpc.call("grant", {
      operation: "confirm",
      sessionID,
      taskID,
      expectedVersion: challengeVersion,
      generation: challengeGeneration,
      challenge,
      termsDigest,
      deployment: DEPLOYMENT,
    }),
    "grant.confirm",
  )
  checks.equal(`grant.${label}.confirm`, confirmed["grantOk"], true)
  const task = captureTask(confirmed["task"])
  if (task === null) throw new Error(`${label}: grant confirm returned no task`)
  checks.equal(`grant.${label}.mode`, task.mode, "limited-correction")
  return task
}

async function pause(sessionID: string, taskID: string, expectedVersion: number): Promise<ClosedPause> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  const paused = record(
    await rpc.call("pauseAndAwait", { callerSessionID: sessionID, taskID, expectedVersion }),
    "pause",
  )
  const outcome = record(paused["outcome"], "pause.outcome")
  const stopRaw = isRecord(paused["stop"]) ? paused["stop"] : null
  return {
    ok: outcome["ok"] === true,
    stop:
      stopRaw === null
        ? null
        : {
            barrier: string(stopRaw["barrier"], "stop.barrier"),
            drained: bool(stopRaw["drained"], "stop.drained"),
            timedOut: bool(stopRaw["timedOut"], "stop.timedOut"),
            quiesced: bool(stopRaw["quiesced"], "stop.quiesced"),
            reason: nullableString(stopRaw["reason"]),
          },
    task: captureTask(outcome["task"]),
  }
}

interface RecoveryCall {
  readonly facts: RecoveryFacts
  readonly task: TurnSnapshot["task"]
  readonly challenge: string | null
  readonly termsDigest: string | null
}

async function recoveryCall(input: {
  readonly operation: "view" | "prepare" | "confirm"
  readonly sessionID: string
  readonly taskID: string
  readonly mode: "alert" | "limited-correction"
  readonly intent: "transfer-only" | "resume-monitoring"
  readonly expectedVersion?: number
  readonly challenge?: string
  readonly termsDigest?: string
}): Promise<RecoveryCall> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  const response = record(
    await rpc.call("recovery", {
      operation: input.operation,
      sessionID: input.sessionID,
      taskID: input.taskID,
      mode: input.mode,
      intent: input.intent,
      ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
      ...(input.challenge === undefined ? {} : { challenge: input.challenge }),
      ...(input.termsDigest === undefined ? {} : { termsDigest: input.termsDigest }),
      ...(input.mode === "limited-correction" ? { deployment: DEPLOYMENT } : {}),
    }),
    input.operation,
  )
  const payload = isRecord(response["payload"]) ? response["payload"] : null
  const challenge = nullableString(response["challenge"])
  if (challenge !== null) nonces.add(challenge)
  return {
    facts: captureRecoveryFacts({
      payload: response["payload"],
      evidence: response["evidence"],
      evidenceMissing: response["evidenceMissing"],
      portAvailable: response["portAvailable"],
      reads: response["reads"],
      runtime: runtimeFacts,
    }),
    task: payload === null ? null : captureTask(payload["task"]),
    challenge,
    termsDigest: nullableString(response["termsDigest"]),
  }
}

async function prepareAndConfirm(
  input: {
    readonly sessionID: string
    readonly taskID: string
    readonly expectedVersion: number
    readonly mode: "alert" | "limited-correction"
    readonly intent: "transfer-only" | "resume-monitoring"
  },
  label: string,
): Promise<{ readonly task: TaskFacts; readonly prepare: RecoveryCall; readonly confirm: RecoveryCall }> {
  const prepare = await recoveryCall({ ...input, operation: "prepare" })
  checks.equal(`recovery.${label}.prepare`, prepare.facts.ok, true)
  if (!prepare.facts.ok) {
    throw new Error(
      `recovery.${label}.prepare refused: ${prepare.facts.failure?.code ?? prepare.facts.evidenceMissing ?? "unknown"}`,
    )
  }
  if (prepare.task === null || prepare.challenge === null || prepare.termsDigest === null) {
    throw new Error(`recovery.${label}.prepare returned no challenge or task`)
  }
  const confirm = await recoveryCall({
    ...input,
    operation: "confirm",
    expectedVersion: prepare.task.version,
    challenge: prepare.challenge,
    termsDigest: prepare.termsDigest,
  })
  checks.equal(`recovery.${label}.confirm`, confirm.facts.ok, true)
  if (!confirm.facts.ok || confirm.task === null) {
    throw new Error(
      `recovery.${label}.confirm refused: ${confirm.facts.failure?.code ?? confirm.facts.evidenceMissing ?? "unknown"}`,
    )
  }
  return { task: confirm.task, prepare, confirm }
}

function attemptsOf(snapshot: TurnSnapshot): NonNullable<TurnSnapshot["attempts"]> {
  return snapshot.attempts ?? []
}

function lastAttempt(snapshot: TurnSnapshot): NonNullable<TurnSnapshot["attempts"]>[number] | null {
  const attempts = attemptsOf(snapshot)
  return attempts.length === 0 ? null : attempts[attempts.length - 1]!
}

async function outcomeOf(sessionID: string, timeoutMs = TURN_TIMEOUT_MS): Promise<string> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = await client.getSession(sessionID)
    if (info.outcome !== undefined) return info.outcome
    await sleep(POLL_MS)
  }
  throw new Error(`session ${sessionID} reached no terminal outcome within ${timeoutMs} ms`)
}

async function transcript(sessionID: string): Promise<string> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  const messages = await client.context(sessionID)
  return messages
    .map((message) => {
      if (message.text !== undefined) return message.text
      return (message.content ?? [])
        .map((part) => (typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
        .join("")
    })
    .join("\n")
}

async function userMessageCount(sessionID: string): Promise<number> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  return (await client.context(sessionID)).filter((message) => message.type === "user").length
}

/* ------------------------------------------------------------------ */
/* A. A held business turn across a supervision pause                  */
/* ------------------------------------------------------------------ */

async function heldBusinessScenario(): Promise<void> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  if (stub === undefined) throw new Error("the W5 stub is not started")
  const session = await createRoot("W5 held business")
  checks.add("business.session", session.id.length > 0)
  let task = await enroll(session.id, "w5-held-enroll")
  const version = task.version

  await client.prompt(session.id, `${STUB_HOLD_DIRECTIVE} W5 business turn remains in flight`)
  await stub.waitForHeld(15_000)
  checks.add("business.heldRequest", stub.held() > 0, stub.held())

  const running = await waitFor(
    "business running observation",
    () => turnState(session.id, task.taskID),
    (state) =>
      state.available &&
      state.host?.execution?.state === "running" &&
      state.observation !== null &&
      state.observation.state !== "idle-candidate",
  )
  checks.equal("business.runningBeforePause", running.host?.execution?.state, "running")
  checks.add(
    "business.observationBeforePause",
    running.observation !== null && running.observation.state !== "idle-candidate",
    running.observation?.state ?? null,
  )
  const usersBefore = await userMessageCount(session.id)

  const paused = await pause(session.id, task.taskID, version)
  checks.equal("business.pauseOk", paused.ok, true)
  checks.add("stop.barrierStored", paused.stop?.barrier === "stored", paused.stop?.barrier ?? null)
  checks.equal("stop.drained", paused.stop?.drained, true)
  checks.equal("stop.notTimedOut", paused.stop?.timedOut, false)
  checks.equal("stop.quiesced", paused.stop?.quiesced, true)
  checks.equal("business.pauseStopQuiesced", paused.stop?.quiesced, true)
  checks.equal("business.pauseState", paused.task?.watchState, "paused")

  const afterPause = await turnState(session.id, task.taskID)
  checks.equal("stop.state", afterPause.stop?.state, "quiesced")
  checks.add("stop.closed", afterPause.stop?.closedAt !== null && afterPause.stop?.closedAt !== undefined)
  checks.equal("stop.binding", afterPause.task?.generation, task.generation)
  checks.add(
    "stop.bindingOwner",
    afterPause.stop?.available === true &&
      afterPause.stop?.state === "quiesced" &&
      afterPause.stop.boundToThisActivation,
  )
  checks.add(
    "stop.binding",
    afterPause.stop?.state === "quiesced" && afterPause.stop?.closedAt !== null,
  )

  // The business turn is untouched: the stub still holds the response, the
  // session has no terminal outcome, and no watchdog prompt was added.
  checks.add("business.stillRunningAfterPause", stub.held() > 0, stub.held())
  const sessionInfo = await client.getSession(session.id)
  checks.equal("business.stillRunningOutcome", sessionInfo.outcome, undefined)
  checks.equal("business.noWatchdogPrompt", await userMessageCount(session.id), usersBefore)

  // Fresh resume evidence sees a running target and refuses; the stop proof
  // remains valid and no challenge is issued.
  const refused = await recoveryCall({
    operation: "prepare",
    sessionID: session.id,
    taskID: task.taskID,
    mode: "alert",
    intent: "resume-monitoring",
    expectedVersion: afterPause.task?.version ?? version,
  })
  checks.equal("business.resumeRefusedWhileRunning", refused.facts.ok, false)
  checks.equal("business.resumeRefusedReason", refused.facts.evidenceMissing, "execution-not-idle")
  checks.add("business.resumeNoChallenge", refused.challenge === null)
  checks.equal("business.resumeGenerationUnchanged", (await turnState(session.id, task.taskID)).task?.generation, task.generation)

  stub.release()
  const outcome = await outcomeOf(session.id)
  checks.equal("business.releasedCompleted", outcome, "succeeded")
  const text = await transcript(session.id)
  checks.add("business.completedText", text.includes(STUB_HELD_TEXT))
  checks.equal("business.heldAfterRelease", stub.held(), 0)
  const finalState = await turnState(session.id, task.taskID)
  checks.equal("business.finalPauseState", finalState.task?.watchState, "paused")
  checks.equal("business.noCorrectionDelivery", (await diagnostics()).deliverySends, 0)

  // A real idle baseline now exists; the same task can be resumed.
  const resumed = await prepareAndConfirm(
    {
      sessionID: session.id,
      taskID: task.taskID,
      expectedVersion: finalState.task?.version ?? version,
      mode: "alert",
      intent: "resume-monitoring",
    },
    "business",
  )
  checks.equal("business.resumeGeneration", resumed.task?.generation, task.generation + 1)
  scenarios.business = {
    sessionID: session.id,
    taskID: task.taskID,
    heldBeforePause: true,
    stoppedQuiesced: paused.stop?.quiesced === true,
    stillRunningAfterPause: true,
    resumeRefused: refused.facts.evidenceMissing,
    finalGeneration: resumed.task?.generation ?? null,
  }
}

/* ------------------------------------------------------------------ */
/* B. A real correction delivery held across pause                     */
/* ------------------------------------------------------------------ */

async function deliveryHoldScenario(): Promise<{ sessionID: string; taskID: string }> {
  if (client === undefined || rpc === undefined || stub === undefined)
    throw new Error("the W5 harness is not started")
  const session = await createRoot("W5 delivery hold")
  let task = await enroll(session.id, "w5-delivery-enroll")

  // A real protocol report is the target's participation; the correction gate
  // requires it and the stub emits the tool call from the harness prompt.
  const beginArgs = {
    action: "watch",
    watch: {
      operation: "report",
      taskID: task.taskID,
      expectedVersion: task.version,
      reportId: `w5-begin-${task.taskID}`,
      kind: "begin",
      evidence: {},
    },
  }
  await client.prompt(
    session.id,
    `${STUB_TOOL_DIRECTIVE} name=peers args=${Buffer.from(JSON.stringify(beginArgs)).toString("base64url")}`,
  )
  await outcomeOf(session.id)
  let shown = await turnState(session.id, task.taskID)
  checks.equal("correction.participation", shown.task?.participation, "seen")

  // Park the real delivery before its real host call, then confirm the grant.
  const sendsBefore = (await diagnostics()).deliverySends
  await rpc.call("deliveryControl", { operation: "hold" })
  task = await grant(session.id, task.taskID, shown.task?.version ?? task.version, "delivery")

  // The observer reaches an idle candidate and the executor attempts a real
  // send; the injected wrapper parks it before the real port call. The actual
  // port counter must not advance while the wrapper is parked.
  await waitFor(
    "delivery held in flight",
    () => diagnostics(),
    (diag) => diag.deliveryHeldCalls >= 1,
    20_000,
  )
  const heldDiagnostics = await diagnostics()
  const inFlight = await turnState(session.id, task.taskID)
  checks.equal("delivery.heldInFlight", inFlight.attempts?.[0]?.phase, "sending")
  checks.add("delivery.heldWrapperEntry", heldDiagnostics.deliveryHeldCalls >= 1, heldDiagnostics.deliveryHeldCalls)
  checks.equal("delivery.actualPortCallsWhileHeld", heldDiagnostics.deliverySends, sendsBefore)

  const paused = await pause(session.id, task.taskID, inFlight.task?.version ?? task.version)
  checks.equal("delivery.pauseOk", paused.ok, true)
  checks.equal("delivery.timeout", paused.stop?.timedOut, true)
  checks.equal("delivery.drainedFalse", paused.stop?.drained, false)
  checks.equal("delivery.noProof", paused.stop?.quiesced, false)
  const stoppedState = await turnState(session.id, task.taskID)
  checks.equal("delivery.ledgerStopping", stoppedState.stop?.state, "stopping")
  checks.add("delivery.ledgerStoppingClosed", stoppedState.stop?.closedAt === null)
  checks.equal("delivery.attemptStillSending", stoppedState.attempts?.[0]?.phase, "sending")
  checks.equal("delivery.actualPortCallsAfterTimeout", (await diagnostics()).deliverySends, sendsBefore)

  // No forced takeover: recovery sees a stopping stop record and does not even
  // issue a challenge, because the previous safe attempt has not settled.
  const refused = await recoveryCall({
    operation: "prepare",
    sessionID: session.id,
    taskID: task.taskID,
    mode: "limited-correction",
    intent: "resume-monitoring",
    expectedVersion: stoppedState.task?.version ?? task.version,
  })
  checks.equal("delivery.noForcedTakeover", refused.facts.ok, false)
  checks.add("delivery.noForcedTakeover", refused.challenge === null)
  checks.equal("delivery.noGeneration", (await turnState(session.id, task.taskID)).task?.generation, task.generation)

  // Release the wrapper: exactly one real port call is made, and the accepted
  // admission is recorded on the same attempt/generation. Admission is not a
  // receipt, so the attempt stays open and the proof is still refused.
  await rpc.call("deliveryControl", { operation: "release" })
  const accepted = await waitFor(
    "delivery outcome recorded",
    () => turnState(session.id, task.taskID),
    (state) => lastAttempt(state)?.phase === "accepted",
    20_000,
  )
  checks.equal("delivery.acceptedRecorded", lastAttempt(accepted)?.phase, "accepted")
  checks.equal("delivery.actualPortCallsAfterRelease", (await diagnostics()).deliverySends, sendsBefore + 1)
  checks.equal("delivery.sendCount", (await diagnostics()).deliverySends - sendsBefore, 1)
  // Wait for the real correction turn's receipt (refused because paused).
  const receipted = await waitFor(
    "delivery receipt seen",
    () => turnState(session.id, task.taskID),
    (state) => lastAttempt(state)?.phase === "receipted",
    20_000,
  )
  const receiptAttempt = lastAttempt(receipted)
  const closure = attemptClosure({
    open: receipted.open,
    receiptPermitAt: receiptAttempt?.receiptPermitAt ?? null,
    receiptRefusalReason: receiptAttempt?.receiptRefusalReason ?? null,
  })
  checks.equal("delivery.receiptRefusedPermit", receiptAttempt?.receiptPermitAt, null)
  checks.equal("delivery.receiptRefusalReason", receiptAttempt?.receiptRefusalReason, "task-paused")
  checks.add("delivery.attemptClosed", closure.closed, closure.reason)
  checks.equal("delivery.openAfterReceipt", receipted.open, false)

  let proofAfterReceipt = false
  if (closure.closed) {
    // A paused retry now settles the same task and writes the proof only now.
    const retried = await pause(session.id, task.taskID, receipted.task?.version ?? task.version)
    checks.equal("delivery.proofAfterReceipt", retried.stop?.quiesced, true)
    proofAfterReceipt = retried.stop?.quiesced === true
    const finalState = await turnState(session.id, task.taskID)
    checks.equal("delivery.finalStop", finalState.stop?.state, "quiesced")
    checks.add("delivery.finalStopClosed", finalState.stop?.closedAt !== null)
    checks.equal("delivery.finalPaused", finalState.task?.watchState, "paused")
    checks.equal("delivery.noSecondSend", (await diagnostics()).deliverySends, sendsBefore + 1)
  } else {
    checks.fail(
      "delivery.proofAfterReceipt",
      `not considered: ${closure.reason ?? "the attempt is open"}`,
    )
  }
  scenarios.delivery = {
    sessionID: session.id,
    taskID: task.taskID,
    injectedHold: "private correction-delivery wrapper before the real CorrectionDeliveryPort.send",
    stopTimedOut: paused.stop?.timedOut === true,
    noProofAtTimeout: paused.stop?.quiesced === false,
    actualPortCallsWhileHeld: heldDiagnostics.deliverySends,
    actualPortCallsAfterRelease: (await diagnostics()).deliverySends,
    heldWrapperEntries: heldDiagnostics.deliveryHeldCalls,
    attemptAtTimeout: stoppedState.attempts?.[0]?.phase ?? null,
    attemptAfterRelease: lastAttempt(receipted)?.phase ?? null,
    attemptOpenAfterReceipt: receipted.open,
    attemptClosed: closure.closed,
    proofAfterReceipt,
  }
  return { sessionID: session.id, taskID: task.taskID }
}

/* ------------------------------------------------------------------ */
/* C. Bounded correction after stop/resume                             */
/* ------------------------------------------------------------------ */

/**
 * A fresh real correction lane: no pause and no generation change, so the
 * observer's lifecycle coverage remains valid. This proves the real turn path
 * and the cumulative cap; it deliberately does not stand in for the
 * post-resume case.
 */
async function boundedCorrectionFreshScenario(): Promise<void> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  const session = await createRoot("W5 bounded fresh")
  let task = await enroll(session.id, "w5-bounded-enroll")
  const beginArgs = {
    action: "watch",
    watch: {
      operation: "report",
      taskID: task.taskID,
      expectedVersion: task.version,
      reportId: `w5-bounded-begin-${task.taskID}`,
      kind: "begin",
      evidence: {},
    },
  }
  await client.prompt(
    session.id,
    `${STUB_TOOL_DIRECTIVE} name=peers args=${Buffer.from(JSON.stringify(beginArgs)).toString("base64url")}`,
  )
  await outcomeOf(session.id)
  const shown = await turnState(session.id, task.taskID)
  checks.equal("correction.fresh.participation", shown.task?.participation, "seen")
  task = await grant(session.id, task.taskID, shown.task?.version ?? task.version, "bounded")
  const sendsBefore = (await diagnostics()).deliverySends

  const attempt1 = await waitFor(
    "fresh correction attempt 1",
    () => turnState(session.id, task.taskID),
    (state) => (state.task?.attemptsUsed ?? 0) >= 1 && lastAttempt(state)?.phase === "recovered",
    30_000,
  )
  checks.equal("correction.fresh.attempt1", attempt1.task?.attemptsUsed, 1)
  let attempt2: TurnSnapshot
  try {
    attempt2 = await waitFor(
      "fresh correction attempt 2",
      () => turnState(session.id, task.taskID),
      (state) => (state.task?.attemptsUsed ?? 0) >= 2 && lastAttempt(state)?.phase === "recovered",
      30_000,
    )
  } catch (error) {
    const last = await turnState(session.id, task.taskID)
    checks.fail("correction.fresh.attempt2", {
      error: String(error),
      task: last.task,
      grant: last.grant,
      observation: last.observation,
      attempts: last.attempts,
      gate: last.gate,
    })
    throw error
  }
  checks.equal("correction.fresh.attempt2", attempt2.task?.attemptsUsed, 2)
  const attempt3 = await waitFor(
    "fresh correction attempt 3",
    () => turnState(session.id, task.taskID),
    (state) => (state.task?.attemptsUsed ?? 0) >= 3 && lastAttempt(state)?.phase === "recovered",
    30_000,
  )
  checks.equal("correction.fresh.attempt3", attempt3.task?.attemptsUsed, 3)
  checks.equal("correction.fresh.capLimit", attempt3.task?.attemptsLimit, 3)

  const sendsAtCap = (await diagnostics()).deliverySends
  checks.equal("correction.fresh.sends", sendsAtCap - sendsBefore, 3)
  await sleep(W5_RESEARCH_POLICY.observationMs + W5_WATCH_OPTIONS.idleMs + 1_500)
  const after = await turnState(session.id, task.taskID)
  checks.equal("correction.fresh.cap", after.task?.attemptsUsed, 3)
  checks.equal("correction.fresh.noReplaySends", (await diagnostics()).deliverySends, sendsAtCap)
  const prompts = (await transcript(session.id)).split("[session-peers correction]").length - 1
  checks.equal("correction.fresh.noReplayPrompts", prompts, 3)
  const view = await viewOf(session.id, task.taskID)
  checks.equal("correction.fresh.viewLimit", view.correction?.attempts?.used, 3)
  checks.equal("correction.fresh.viewStop", view.correction?.stop?.reason, "attempt-limit")
  checks.equal(
    "correction.fresh.noReplayPhases",
    after.attempts?.map((attempt) => attempt.phase).join(","),
    "recovered,recovered,recovered",
  )
  scenarios.freshCorrection = {
    sessionID: session.id,
    taskID: task.taskID,
    generation: after.task?.generation ?? null,
    usedAtCap: after.task?.attemptsUsed ?? null,
    sends: sendsAtCap - sendsBefore,
    prompts,
    stopReason: view.correction?.stop?.reason ?? null,
    note: "fresh task, one generation; the post-resume case is recorded separately as blocked",
  }
}

/** A bounded, measured wait for the real post-resume correction attempt. */
const POST_RESUME_WAIT_MS = 20_000

/**
 * The post-resume case, measured rather than assumed.
 *
 * The real recovery must produce a new limited-correction grant for the new
 * generation. After that, the runner waits for a real second attempt and
 * evaluates it with the same success rules a fixed implementation must meet.
 * It is blocked only when no second attempt appears; a partial or incorrect
 * second attempt is a failure. The current run is blocked by the observer
 * lifecycle-coverage gap, but the same function turns green if production
 * later makes the attempt happen and complete.
 */
async function resumeCorrectionScenario(input: {
  sessionID: string
  taskID: string
}): Promise<void> {
  if (client === undefined) throw new Error("the W5 harness is not started")
  const before = await turnState(input.sessionID, input.taskID)
  const usedBefore = before.task?.attemptsUsed ?? 0
  const initialGeneration = before.task?.generation ?? 0
  checks.equal("correction.resume.usedBeforeResume", usedBefore, 1)
  const sendsBefore = (await diagnostics()).deliverySends
  const promptsBefore = (await transcript(input.sessionID)).split("[session-peers correction]").length - 1

  const resumed = await prepareAndConfirm(
    {
      sessionID: input.sessionID,
      taskID: input.taskID,
      expectedVersion: before.task?.version ?? 0,
      mode: "limited-correction",
      intent: "resume-monitoring",
    },
    "resume",
  )
  checks.equal("correction.resume.recoveryGeneration", resumed.task?.generation, initialGeneration + 1)
  checks.equal("correction.resume.usedPreserved", resumed.task?.attemptsUsed, usedBefore)
  checks.add("correction.resume.recoveryConfirmed", true)

  // The persisted grant must match the recovered task and the new generation.
  const afterResume = await turnState(input.sessionID, input.taskID)
  const recoveredGeneration = afterResume.task?.generation ?? 0
  const grant = afterResume.grant
  checks.add("correction.resume.grantPresent", grant !== null)
  checks.equal("correction.resume.grantState", grant?.state, "granted")
  checks.equal("correction.resume.grantMode", grant?.mode, "limited-correction")
  checks.equal(
    "correction.resume.grantGeneration",
    grant === null ? null : grant.generation,
    recoveredGeneration,
  )
  checks.add(
    "correction.resume.grantMatchesRecovered",
    grant !== null &&
      grant.generation === recoveredGeneration &&
      recoveredGeneration === initialGeneration + 1,
    { grantGeneration: grant?.generation ?? null, recoveredGeneration, initialGeneration },
  )
  checks.equal("correction.resume.active", afterResume.task?.watchState, "active")

  // A real second attempt must appear within the measured bounded wait. The
  // wait stops early on recovery; otherwise the last observed state is judged.
  const deadline = Date.now() + POST_RESUME_WAIT_MS
  let latest = afterResume
  while (Date.now() < deadline) {
    latest = await turnState(input.sessionID, input.taskID)
    const next = latest.attempts?.find((attempt) => attempt.ordinal === usedBefore + 1)
    if (next !== undefined && next.phase === "recovered") break
    await sleep(POLL_MS)
  }
  const promptsAfter = (await transcript(input.sessionID)).split("[session-peers correction]").length - 1
  const facts: ResumeFacts = {
    expectedTaskID: input.taskID,
    expectedSessionID: input.sessionID,
    initialGeneration,
    initialAttempts: usedBefore,
    taskID: latest.task?.taskID ?? "",
    targetSessionID: latest.task?.targetSessionID ?? "",
    generation: latest.task?.generation ?? 0,
    attemptsUsed: latest.task?.attemptsUsed ?? 0,
    attempts: (latest.attempts ?? []).map((attempt) => ({
      ordinal: attempt.ordinal,
      phase: attempt.phase,
      claimedGeneration: attempt.claimedGeneration,
      receiptPermitAt: attempt.receiptPermitAt,
      receiptRefusalReason: attempt.receiptRefusalReason,
      recoveredAt: attempt.recoveredAt,
    })),
    sendsBefore,
    sendsAfter: (await diagnostics()).deliverySends,
    promptsBefore,
    promptsAfter,
    boundedWaitMs: POST_RESUME_WAIT_MS,
  }
  const verdict = evaluateResumeAttempt(facts)
  const nextAttempt = facts.attempts.find((attempt) => attempt.ordinal === usedBefore + 1) ?? null
  checks.add("correction.resume.observation", true, latest.observation)
  checks.add("correction.resume.attempt2", verdict.status === "passed", {
    status: verdict.status,
    reason: verdict.reason,
    details: verdict.details,
    observation: latest.observation,
    task: latest.task,
    grant: latest.grant,
  })
  if (verdict.status === "passed") {
    checks.add(
      "correction.resume.identity",
      facts.taskID === input.taskID && facts.targetSessionID === input.sessionID,
    )
    checks.add(
      "correction.resume.attemptGeneration",
      nextAttempt !== null && nextAttempt.claimedGeneration === recoveredGeneration,
      { claimedGeneration: nextAttempt?.claimedGeneration ?? null, recoveredGeneration },
    )
    checks.add(
      "correction.resume.attemptOrdinal",
      nextAttempt !== null && nextAttempt.ordinal === usedBefore + 1,
      { expected: usedBefore + 1, observed: nextAttempt?.ordinal ?? null },
    )
    checks.add(
      "correction.resume.receipt",
      nextAttempt !== null && nextAttempt.receiptPermitAt !== null && nextAttempt.recoveredAt !== null,
      { permitAt: nextAttempt?.receiptPermitAt ?? null, recoveredAt: nextAttempt?.recoveredAt ?? null },
    )
    checks.add(
      "correction.resume.send",
      facts.sendsAfter - facts.sendsBefore >= 1,
      { before: facts.sendsBefore, after: facts.sendsAfter },
    )
    checks.add(
      "correction.resume.noReplay",
      facts.promptsAfter === facts.attemptsUsed && facts.attempts.length === facts.attemptsUsed,
      { prompts: facts.promptsAfter, attemptsUsed: facts.attemptsUsed, rows: facts.attempts.length },
    )
  }

  if (verdict.status === "blocked") {
    blocker = {
      code: "W5_OBSERVER_LIFECYCLE_COVERAGE",
      message:
        `Within the measured ${POST_RESUME_WAIT_MS} ms after a real recovery generation change, no second correction attempt appeared; ` +
        `attempts.used stayed ${facts.attemptsUsed}, actual sends stayed ${facts.sendsAfter}, and correction prompts stayed ${facts.promptsAfter}. ` +
        `The last observed sample was ${latest.observation?.state ?? "absent"} ` +
        `(${latest.observation?.reason ?? "no reason"}). ` +
        "Source inspection indicates there is no path to restore lifecycle coverage for this existing session; " +
        "the longer-term and new-observer cases are inferred from source, not measured here.",
      sources: [
        "src/watch/observe.ts:194 clearSessionFacts sets lifecycleCovered=false",
        "src/watch/observe.ts:209-219 resetTargetFacts is called on an owner/generation change",
        "src/watch/observe.ts:1396-1414 fenceTask also calls resetTargetFacts on pause",
        "src/watch/observe.ts:260-275 session.created restores coverage only for a session ID absent from everSeenSessions",
        "src/watch/observe.ts:926-930 observe() returns untrusted unknown when lifecycleCovered is false",
        "src/watch/observe.ts:112-127 createWatchObserver deps carry no session-observation port; typed recovery evidence is never fed back",
      ],
      reproduction: {
        measured: {
          taskID: input.taskID,
          sessionID: input.sessionID,
          oldGeneration: initialGeneration,
          newGeneration: facts.generation,
          boundedWaitMs: POST_RESUME_WAIT_MS,
          lastObservedSample: latest.observation,
          attemptsUsedBefore: usedBefore,
          attemptsUsedAfterWait: facts.attemptsUsed,
          deliverySendsBefore: facts.sendsBefore,
          deliverySendsAfterWait: facts.sendsAfter,
          correctionPromptsBefore: facts.promptsBefore,
          correctionPromptsAfter: facts.promptsAfter,
          grant: latest.grant,
          note: "same task identity, active watch, granted generation-2 correction, no second correction attempt in the measured wait",
        },
        inferred: {
          sameObserverPreviouslyCovered:
            "source indicates lifecycleCovered stays false after the generation change; only the measured wait and observation above are direct evidence",
          newObserverExistingSession:
            "not measured; source indicates an existing session also has no session.created after a new observer starts",
          coveredOnlyCase:
            "a session created after the observer started and never regenerated (the fresh correction lane above)",
          typedRecoveryEvidenceFedBackToObserver: false,
        },
      },
    }
  }
  scenarios.postResumeCorrection = {
    sessionID: input.sessionID,
    taskID: input.taskID,
    recoveryConfirmed: true,
    generation: facts.generation,
    grant: latest.grant,
    observation: latest.observation,
    attemptsUsed: facts.attemptsUsed,
    sends: facts.sendsAfter,
    prompts: facts.promptsAfter,
    status: verdict.status,
    blocked: verdict.status === "blocked",
    boundedWaitMs: POST_RESUME_WAIT_MS,
    verdict: { status: verdict.status, reason: verdict.reason, details: verdict.details },
    conditions: {
      sameObserverPreviouslyCovered: { measured: true, status: verdict.status },
      newObserverExistingSession: {
        measured: false,
        inferred: true,
        note: "not instantiated; source suggests the same coverage gap for an existing session",
      },
      coveredOnlyCase: "session created after observer start and never regenerated",
      typedRecoveryEvidenceFedBackToObserver: false,
    },
  }
}

/* ------------------------------------------------------------------ */
/* D. Ledger/view phase facts                                          */
/* ------------------------------------------------------------------ */

interface ViewTask {
  readonly taskID: string
  readonly watchState: string
  readonly taskState: string
  readonly generation: number
  readonly version: number
  readonly attempts: { readonly used: number; readonly limit: number }
  readonly correction: {
    readonly actual: string
    readonly phase: string
    readonly attempts: { readonly used: number; readonly limit: number }
    readonly stop: { readonly reason: string } | null
    readonly history: readonly { readonly ordinal: number; readonly phase: string }[]
  } | null
}

async function viewOf(sessionID: string, taskID: string): Promise<ViewTask> {
  const state = await turnState(sessionID, taskID)
  if (state.task === null || state.view === null) throw new Error(`no view for task ${taskID}`)
  return {
    taskID: state.task.taskID,
    watchState: state.task.watchState,
    taskState: state.task.taskState,
    generation: state.task.generation,
    version: state.task.version,
    attempts: state.view.attempts,
    correction: state.view.correction,
  }
}

async function statesScenario(): Promise<void> {
  const business = record(scenarios["business"], "scenarios.business")
  const delivery = record(scenarios["delivery"], "scenarios.delivery")
  const correction = record(scenarios["freshCorrection"], "scenarios.freshCorrection")
  const postResume = record(scenarios["postResumeCorrection"], "scenarios.postResumeCorrection")
  const deliveryState = await turnState(
    string(delivery["sessionID"], "delivery.sessionID"),
    string(delivery["taskID"], "delivery.taskID"),
  )
  const view = await viewOf(
    string(correction["sessionID"], "freshCorrection.sessionID"),
    string(correction["taskID"], "freshCorrection.taskID"),
  )
  checks.equal("states.businessVsWatcher", business["stoppedQuiesced"], true)
  checks.equal("states.deliveryTimeout", delivery["stopTimedOut"], true)
  checks.equal("states.deliveryAttempt", delivery["attemptAfterRelease"], "receipted")
  checks.equal("states.finalTask", deliveryState.task?.watchState, "active")
  checks.equal("states.finalStop", deliveryState.stop?.state, null)
  checks.equal("states.viewAttempts", view.attempts.used, correction["usedAtCap"] ?? 3)
  checks.equal("states.postResumeStatusRecorded", typeof postResume["status"], "string")
  checks.equal("states.postResumeWait", postResume["boundedWaitMs"], POST_RESUME_WAIT_MS)
  checks.add(
    "states.postResumeObservation",
    postResume["observation"] !== null,
    isRecord(postResume["observation"]) ? postResume["observation"] : null,
  )
  checks.add("states.viewActual", typeof view.correction?.actual === "string", view.correction?.actual ?? null)
  checks.add("states.hostExecution", typeof deliveryState.host?.execution?.state === "string", deliveryState.host?.execution?.state ?? null)
  checks.add("states.retryObserved", deliveryState.host?.retryPresent === false, deliveryState.host?.retryPresent ?? null)
  scenarios.states = {
    business: {
      watcherStop: business["stoppedQuiesced"],
      businessTurnSurvived: business["stillRunningAfterPause"],
    },
    delivery: {
      timeout: delivery["stopTimedOut"],
      noProof: delivery["noProofAtTimeout"] === true,
      afterRelease: delivery["attemptAfterRelease"],
    },
    correction: {
      generation: correction["generation"],
      usedAtCap: correction["usedAtCap"],
      stopReason: correction["stopReason"],
    },
    postResume: {
      generation: postResume["generation"],
      status: postResume["status"],
      blocked: postResume["blocked"],
      boundedWaitMs: postResume["boundedWaitMs"],
      observation: postResume["observation"],
      attemptsUsed: postResume["attemptsUsed"],
      sends: postResume["sends"],
      prompts: postResume["prompts"],
    },
    view: { actual: view.correction?.actual ?? null, attempts: view.attempts },
    hostExecution: deliveryState.host?.execution?.state ?? null,
    retryPresent: deliveryState.host?.retryPresent ?? null,
  }
}

/* ------------------------------------------------------------------ */
/* E. A real child permission and form pending at pause                */
/* ------------------------------------------------------------------ */

async function childPendingScenario(): Promise<void> {
  if (client === undefined || api === undefined) throw new Error("the W5 harness is not started")
  const parent = await createRoot("W5 child parent")
  const child = await createChild(parent.id, "W5 child permission")
  checks.equal("child.parent", child.parentID, parent.id)

  let task = await enroll(child.id, "w5-child-permission")
  const shellArgs = { command: "true", workdir: projectA }
  await client.prompt(
    child.id,
    `${STUB_TOOL_DIRECTIVE} name=shell args=${Buffer.from(JSON.stringify(shellArgs)).toString("base64url")}`,
  )
  const permission = await waitForPermission(child.id, "shell", 15_000)
  checks.add("child.permissionPending", permission !== null, permission?.action ?? null)
  permissionSources["shell"] = "project-config"
  const waiting = await waitFor(
    "child permission observed",
    () => turnState(child.id, task.taskID),
    (state) =>
      state.available &&
      state.host?.execution?.state === "running" &&
      state.observation !== null &&
      state.observation.state === "normal-waiting" &&
      findWait(state, "permission", "active"),
  )
  checks.equal("child.permissionExecution", waiting.host?.execution?.state, "running")

  const paused = await pause(child.id, task.taskID, task.version)
  checks.equal("child.permissionPause", paused.ok, true)
  checks.equal("child.pauseHeld", paused.task?.watchState, "paused")
  checks.add("child.pauseNotStopped", paused.task?.watchState !== "ended", paused.task?.watchState ?? null)
  checks.equal("child.permissionStillPending", (await api.listPermissions(child.id, projectA)).length >= 1, true)
  const permissionRefusal = await recoverRefusal(
    child.id,
    task.taskID,
    paused.task?.version ?? task.version,
    ["permission-pending"],
  )
  checks.equal("child.permissionRecoveryRefused", permissionRefusal, "permission-pending")

  const permissionNow = await api.listPermissions(child.id, projectA)
  const request = permissionNow[0]
  if (request === undefined) throw new Error("the pending permission disappeared before it could be cleared")
  await api.replyPermission(child.id, request.id, "once", projectA)
  await outcomeOf(child.id)
  const afterClear = await turnState(child.id, task.taskID)
  checks.equal("child.clearKeepsPause", afterClear.task?.watchState, "paused")
  checks.equal("child.clearGeneration", afterClear.task?.generation, task.generation)
  checks.equal("child.permissionCleared", (await api.listPermissions(child.id, projectA)).length, 0)

  // A second child session raises a real question form (one live task per session).
  const childForm = await createChild(parent.id, "W5 child form")
  checks.equal("child.formChild", childForm.parentID, parent.id)
  let formTask = await enroll(childForm.id, "w5-child-form")
  const questionArgs = {
    questions: [{ question: "W5 form pending at pause", header: "W5", options: [] }],
  }
  await client.prompt(
    childForm.id,
    `${STUB_TOOL_DIRECTIVE} name=question args=${Buffer.from(JSON.stringify(questionArgs)).toString("base64url")}`,
  )
  const maybePermission = await waitForPermission(childForm.id, "question", 3_000).catch(() => null)
  if (maybePermission !== null) {
    permissionSources["question"] = "project-config"
    await api.replyPermission(childForm.id, maybePermission.id, "once", projectA)
  } else {
    permissionSources["question"] = "default-allow"
  }
  const form = await waitForForm(childForm.id, 15_000)
  checks.add("child.formPending", form !== null, form?.id ?? null)
  if (form === null) throw new Error("the real question form never appeared")
  const formWaiting = await waitFor(
    "child form observed",
    () => turnState(childForm.id, formTask.taskID),
    (state) =>
      state.available &&
      state.host?.execution?.state === "running" &&
      findWait(state, "form", "active"),
  )
  checks.equal("child.formExecution", formWaiting.host?.execution?.state, "running")
  const formPaused = await pause(childForm.id, formTask.taskID, formTask.version)
  checks.equal("child.formPause", formPaused.ok, true)
  checks.equal("child.formPauseHeld", formPaused.task?.watchState, "paused")
  checks.equal("child.formStillPending", (await api.getForm(childForm.id, form.id, projectA)).status, "pending")
  const formRefusal = await recoverRefusal(
    childForm.id,
    formTask.taskID,
    formPaused.task?.version ?? formTask.version,
    ["forms-pending", "execution-not-idle"],
  )
  checks.add("child.formRecoveryRefused", formRefusal !== null, formRefusal)
  checks.add("child.formRefusalReason", formRefusal !== null, formRefusal)

  const field = form.fields[0]
  if (field === undefined) throw new Error("the real question form carried no field")
  await api.replyForm(childForm.id, form.id, { [field.key]: "W5 answer" }, projectA)
  await outcomeOf(childForm.id)
  const afterForm = await turnState(childForm.id, formTask.taskID)
  checks.equal("child.formClearKeepsPause", afterForm.task?.watchState, "paused")
  checks.equal("child.formGeneration", afterForm.task?.generation, formTask.generation)
  checks.equal("child.formAnswered", (await api.getForm(childForm.id, form.id, projectA)).status, "answered")
  scenarios.child = {
    parentID: parent.id,
    childID: child.id,
    formChildID: childForm.id,
    permission: {
      taskID: task.taskID,
      action: permission?.action ?? null,
      source: permissionSources["shell"] ?? null,
      refusal: permissionRefusal,
    },
    form: {
      taskID: formTask.taskID,
      id: form.id,
      source: permissionSources["question"] ?? null,
      refusal: formRefusal,
    },
    watcherStopQuiesced: paused.stop?.quiesced ?? null,
    formWatcherStopQuiesced: formPaused.stop?.quiesced ?? null,
    businessRunningAtPause: true,
    pauseBeforePermissionClear: paused.task?.watchState ?? null,
    pauseAfterPermissionClear: afterClear.task?.watchState ?? null,
    pauseAfterFormClear: afterForm.task?.watchState ?? null,
  }
}

async function waitForPermission(
  sessionID: string,
  action: string,
  timeoutMs: number,
): Promise<PermissionRef | null> {
  if (api === undefined) throw new Error("the W5 harness is not started")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const listed = await api.listPermissions(sessionID, projectA)
    const found = listed.find((item) => item.action === action)
    if (found !== undefined) return found
    await sleep(POLL_MS)
  }
  return null
}

async function waitForForm(sessionID: string, timeoutMs: number): Promise<FormDetailWithFields | null> {
  if (api === undefined) throw new Error("the W5 harness is not started")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const listed = await api.listForms(sessionID, projectA)
    const first = listed[0]
    if (first !== undefined) {
      const detail = await api.getFormDetail(sessionID, first.id, projectA)
      if (detail.status === "pending") return detail
    }
    await sleep(POLL_MS)
  }
  return null
}

async function recoverRefusal(
  sessionID: string,
  taskID: string,
  expectedVersion: number,
  reasons: readonly string[],
): Promise<string | null> {
  const refused = await recoveryCall({
    operation: "prepare",
    sessionID,
    taskID,
    mode: "alert",
    intent: "resume-monitoring",
    expectedVersion,
  })
  if (refused.facts.ok || refused.challenge !== null) return null
  const observed = refused.facts.evidenceMissing ?? refused.facts.missingEvidence
  return observed !== null && reasons.includes(observed) ? observed : null
}

async function diagnostics(): Promise<{
  deliverySends: number
  deliveryHeldCalls: number
  counts: Record<string, number>
}> {
  if (rpc === undefined) throw new Error("the W5 harness is not started")
  const raw = record(await rpc.call("diagnostics", {}), "diagnostics")
  const counts = isRecord(raw["counts"]) ? raw["counts"] : {}
  return {
    deliverySends: number(raw["deliverySends"], "deliverySends"),
    deliveryHeldCalls: number(raw["deliveryHeldCalls"], "deliveryHeldCalls"),
    counts: Object.fromEntries(
      Object.entries(counts).map(([key, value]) => [key, number(value, `counts.${key}`)]),
    ),
  }
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

try {
  stub = await startStubModel()
  const password = `watch64-${randomUUID()}`
  instance = await startInstance({
    layout,
    password,
    opencodeBin: artifactPath,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    env: baseEnvironment,
    stubBaseUrl: `${stub.url}/v1`,
  })
  ledger.add("phase-1", instance)
  api = createHostApi(instance.url, password)
  client = createClient(instance.url, password)
  rpc = createWatchRpc(instance.url, password, projectA)
  await api.loadLocation(projectA)

  const deadline = Date.now() + 15_000
  let hello: Record<string, unknown> | undefined
  while (Date.now() < deadline) {
    try {
      const candidate = record(await rpc.call("hello", {}), "hello")
      if (candidate["ok"] === true) {
        hello = candidate
        break
      }
    } catch {
      // The private plugin is still activating.
    }
    await sleep(POLL_MS)
  }
  if (hello === undefined) throw new Error("the W5 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  activationID = string(hello["activationID"], "hello.activationID")
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)
  checks.equal("hello.candidateTuple", W1_CANDIDATE(), `cli/${WATCH64_ARTIFACT.version}/linux/x64`)

  await heldBusinessScenario()
  const delivery = await deliveryHoldScenario()
  await resumeCorrectionScenario(delivery)
  await boundedCorrectionFreshScenario()
  await statesScenario()
  await childPendingScenario()

  const finalDiagnostics = await diagnostics()
  scenarios.diagnostics = finalDiagnostics
  const logText = readFileSync(probeLogPath, "utf8")
  checks.equal("log.noGoal", logText.includes(W5_GOAL), false)
  checks.add("log.probeNoNonce", !containsNonce(logText))
  runningCompleted = true
  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W5 server did not stop"
    checks.add("isolation.cleanupConfirmed", false)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
  stubStop = await stopStubHandle(stub)
  stub = undefined
  checks.add("isolation.stubStopped", stubStop.stopped, stubStop)
}

const serverRecords = ledger.records.map((entry) => ({
  phase: entry.phase,
  pid: entry.handle.pid,
  port: entry.handle.port,
  stopped: entry.last?.stopped ?? false,
  portClosed: entry.last?.portClosed ?? false,
  observed: entry.last?.observed ?? "not stopped",
  attempts: entry.attempts,
  confirmed: entry.state === "stopped",
}))
const liveAfter = readLiveService(liveServicePath)
const liveUntouched = liveBefore.digest === liveAfter.digest
for (const server of serverRecords)
  checks.add(`isolation.stop.${server.phase}`, server.confirmed, server.observed)
checks.add("isolation.liveServiceUntouched", liveUntouched, {
  before: liveBefore.digest,
  after: liveAfter.digest,
})
checks.add("isolation.allServersStopped", ledger.unconfirmed.length === 0)

const completedGroups = new Set<CoverageGroup>(["isolation"])
if (runningCompleted) completedGroups.add("watch")
const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null && blocker === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const verified = verifiedCoverage(claims, completedGroups, checks.entries)
const reportPath = join(ensureScratchRoot(), `watch64-W5-report.${randomUUID().slice(0, 6)}.json`)

const reportFor = (reportOk: boolean, failure: string | null, failedNames: readonly string[], verifiedNames: readonly string[]) => ({
  ok: reportOk,
  failure,
  guard: { confirmation: true, composition: "actual-host-actual-modules-private", model: "scripted-local-stub" },
  runtime: runtimeFacts,
  artifact: {
    path: artifactPath,
    sha256: artifactHash,
    versionOutput,
    version: WATCH64_ARTIFACT.version,
    channel: WATCH64_ARTIFACT.channel,
    correctionCandidateTuple: W5_CORRECTION_TUPLE,
  },
  isolation: {
    liveServiceDigestBefore: liveBefore.digest,
    liveServiceDigestAfter: liveAfter.digest,
    liveServiceUntouched: liveUntouched,
    serviceJsonState: liveBefore.digest === MISSING ? "missing" : "present",
    servers: serverRecords,
    stubStopped: stubStop.stopped,
    stubStop,
  },
  resources: {
    scratchRoot,
    database: layout.database,
    probeLog: probeLogPath,
    serverLog: layout.serverLog,
    retained,
  },
  checks: checks.entries,
  failed: failedNames,
  blocked: blocker !== null,
  blocker,
  coverage: {
    planned: claims.map((claim) => claim.name),
    verified: verifiedNames,
    blocked: blocker === null ? [] : ["post-resume correction re-baselines after the generation change"],
    notCovered,
  },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    productionCorrectionWhitelist: "unchanged",
    promptAdmission: "harness-only",
    modelRequestMeasured: true,
    externalModelEndpointMeasured: false,
    model: "scripted-local-stub",
    permissionConfig: W5_PROJECT_SETTINGS,
    permissionSources,
    permissionAttribution: {
      shell: "the project config carries shell=ask; the host default for shell is also ask, so this prompt alone does not isolate the config",
      question: "the default agent allows question; an observed question permission therefore proves the project-config ask rule applied, while no permission means the form started directly",
    },
    correctionPolicyFixture: {
      ...W5_RESEARCH_POLICY,
      productionMinimumObservationMs: 5 * 60_000,
      labelled: "private research timing fixture; cap and safety gates unchanged",
    },
    injectedDeliveryHold: {
      active: true,
      seam: "private wrapper around the real CorrectionDeliveryPort.send",
      labelled: "injected-fault-controlled",
    },
    businessTurnVsWatcherCall: {
      businessTurn: "held stub provider response; never tracked as an executor call",
      watcherCall: "scenario B parks the real delivery before its real host port call",
    },
  },
  scenarios,
  scenarioError,
  reportPath,
})
const draft = reportFor(false, null, [], [])
const reportLeaks = [...nonces].some((nonce) => JSON.stringify(draft).includes(nonce))
checks.add("log.reportNoNonce", !reportLeaks)
const finalFailed = checks.failed
const blockerMessage = blockerSummary()
const finalOk = finalFailed.length === 0 && scenarioError === null && blockerMessage === null
const finalFailure =
  scenarioError ??
  blockerMessage ??
  (finalFailed.length === 0 ? null : `failed checks: ${finalFailed.map((entry) => entry.name).join(", ")}`)
const finalReport = reportFor(finalOk, finalFailure, finalFailed.map((entry) => entry.name), verified)
let output = JSON.stringify(finalReport, null, 2)
if (reportLeaks) output = redactNonces(output, nonces)
writeFileSync(reportPath, `${output}\n`, { mode: 0o600 })
console.log(output)
if (!finalOk) process.exitCode = 1
if (!retained) rmSync(scratchRoot, { recursive: true, force: true })

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

function blockerSummary(): string | null {
  const current = blocker
  return current === null ? null : `${current.code}: ${current.message}`
}

function containsNonce(text: string): boolean {
  for (const nonce of nonces) if (text.includes(nonce)) return true
  return false
}

function W1_CANDIDATE(): string {
  return `cli/${WATCH64_ARTIFACT.version}/linux/x64`
}
