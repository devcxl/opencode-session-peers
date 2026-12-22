/**
 * W7 permission-at-admission probe: a real pending permission created while a
 * real automatic correction delivery is parked before its real host port call.
 *
 * The harness drives one real business turn through the committed stub and the
 * private actual-host/actual-modules composition. It does not pause the watch
 * and does not change the grant. The only injection is a hold in the private
 * correction-delivery wrapper *before* the real `CorrectionDeliveryPort.send`;
 * this is not a measured slow host call.
 *
 * While the wrapper is held, a real `effect=ask` pending permission is created
 * through the public session permission API for the same idle target. The
 * wrapper is then released, and the probe records the real port call, the real
 * host admission / target turn, the permission state at admission, the receipt
 * permit and whether new progress/recovery actually happened.
 *
 * The tested artifact is the frozen lifecycle candidate
 * (`2.3.0-watchdog-lifecycle.1`), not the production-allowed location tuple
 * (`2.3.0-watchdog-location.1/linux/x64`). This is a candidate/private
 * composition result, not production-entry or exactly-once evidence.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog/64/run-admission-probe.ts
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
import {
  classifyAdmission,
  cleanupPermissionDecision,
  correctionPromptEvidence,
  noQueueWhilePendingCheck,
  observedAdmission,
  sameGrantSnapshot,
  type AdmissionFacts,
  type AdmissionResult,
} from "./admission-facts.ts"
import { probeEnvironment, versionEnvironment } from "./environment.ts"
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import { captureRuntimeFacts, type SafeRuntimeFacts } from "./safe-facts.ts"
import { createWatchRpc, type WatchRpc } from "./watch-rpc.ts"
import { stopStubHandle, type StubStopFacts } from "./running-facts.ts"
import { W5_CORRECTION_TUPLE } from "./watch-plugin/protocol.ts"
import { containsAnyNonce, redactNonces } from "./wait-facts.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const TURN_TIMEOUT_MS = 20_000
const POLL_MS = 100
const DEPLOYMENT = "single-host-same-location" as const
const W7_GOAL = "W7 permission-at-admission probe"
const W7_MODEL = { providerID: STUB_PROVIDER_ID, id: STUB_MODEL_ID } as const
const W7_WATCH_OPTIONS = {
  idleMs: 1_200,
  runningSilentMs: 30_000,
  waitOverdueMs: 60_000,
  tickMs: 200,
} as const
/**
 * One-hour post-attempt research cooldown. The production cap stays three;
 * this only keeps the single-attempt probe from attempting a second turn while
 * cleanup runs. The private research policy accepts up to one hour.
 */
const W7_RESEARCH_POLICY = { observationMs: 60 * 60_000, windowMs: 60 * 60_000 } as const
const PAUSE_CLEANUP_TIMEOUT_MS = 5_000
const PERMISSION_ACTION = "watchdog64.admission-probe"
const ASK_RULE: PermissionRule = { action: PERMISSION_ACTION, resource: "*", effect: "ask" }
/** Production's allowed correction tuple; the tested artifact is NOT this tuple. */
const PRODUCTION_ALLOWED_TUPLE = "2.3.0-watchdog-location.1/linux/x64"
const testedTuple: string = W5_CORRECTION_TUPLE
const productionTuple: string = PRODUCTION_ALLOWED_TUPLE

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
const artifactHashBefore = await hashFile(artifactPath)
if (!hashMatches(artifactHashBefore)) {
  console.error(`artifact sha256 ${artifactHashBefore} does not match ${WATCH64_ARTIFACT.sha256}`)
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
const nonces = new Set<string>()
const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-admission-"))
const layout = candidateLayout(scratchRoot, "admission", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, {
  plugins: [
    {
      package: WATCH_PLUGIN_DIR,
      options: { watch: W7_WATCH_OPTIONS, researchPolicy: W7_RESEARCH_POLICY },
    },
  ],
  stub: true,
})
const probeLogPath = join(layout.root, "admission-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

interface TurnSnapshot {
  readonly available: boolean
  readonly task: {
    readonly taskID: string
    readonly targetSessionID: string
    readonly mode: string
    readonly watchState: string
    readonly version: number
    readonly generation: number
    readonly attemptsUsed: number
    readonly attemptsLimit: number
    readonly participation: string
  } | null
  readonly observation: {
    readonly state: string
    readonly trusted: boolean
    readonly waits: readonly { readonly source: string; readonly status: string }[]
  } | null
  readonly attempts: readonly {
    readonly ordinal: number
    readonly phase: string
    readonly claimedGeneration: number | null
    readonly acceptedAt: number | null
    readonly rejectedAt: number | null
    readonly unknownAt: number | null
    readonly receiptPermitAt: number | null
    readonly receiptRefusalReason: string | null
    readonly recoveredAt: number | null
  }[] | null
  readonly open: boolean | null
  readonly grant: {
    readonly state: string
    readonly version: number
    readonly generation: number
    readonly mode: string
  } | null
  readonly host: {
    readonly kind: string
    readonly execution: { readonly state: string; readonly claimed: boolean; readonly outcome: string | null } | null
    readonly formsCount: number | null
    readonly retryPresent: boolean | null
    readonly inboxCount: number | null
  } | null
}

interface TimelineEvent {
  readonly at: number
  readonly event: string
  readonly facts: Readonly<Record<string, unknown>>
}

let instance: InstanceHandle | undefined
let stub: StubHandle | undefined
let stubStop: StubStopFacts = { attempted: false, stopped: false, observed: "not started" }
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let client: ReturnType<typeof createClient> | undefined
let runtimeFacts: SafeRuntimeFacts | null = null
let scenarioError: string | null = null
let result: AdmissionResult | null = null
let timeline: TimelineEvent[] = []
let sessionID: string | null = null
let taskID: string | null = null
let watchPaused = false
let permissionID: string | null = null
const measured: Record<string, unknown> = {}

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
const nullableString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null
const nullableNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
const bool = (value: unknown, label: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${label} is not a boolean`)
  return value
}

const mark = (event: string, facts: Readonly<Record<string, unknown>> = {}): void => {
  timeline.push({ at: Date.now(), event, facts })
}

function captureTask(value: unknown): TurnSnapshot["task"] {
  if (!isRecord(value)) return null
  const attempts = isRecord(value["attempts"]) ? value["attempts"] : null
  return {
    taskID: string(value["taskID"], "task.taskID"),
    targetSessionID: string(value["targetSessionID"], "task.targetSessionID"),
    mode: string(value["mode"], "task.mode"),
    watchState: string(value["watchState"], "task.watchState"),
    version: number(value["version"], "task.version"),
    generation: number(value["generation"], "task.generation"),
    attemptsUsed: attempts === null ? 0 : number(attempts["used"], "task.attempts.used"),
    attemptsLimit: attempts === null ? 0 : number(attempts["limit"], "task.attempts.limit"),
    participation: nullableString(value["participation"]) ?? "unknown",
  }
}

function captureHost(value: unknown): TurnSnapshot["host"] {
  if (!isRecord(value)) return null
  const execution = isRecord(value["execution"]) ? value["execution"] : null
  return {
    kind: nullableString(value["kind"]) ?? "unknown",
    execution:
      execution === null
        ? null
        : {
            state: nullableString(execution["state"]) ?? "unknown",
            claimed: execution["claimed"] === true,
            outcome: nullableString(execution["outcome"]),
          },
    formsCount: nullableNumber(value["formsCount"]),
    retryPresent: value["retryPresent"] === true,
    inboxCount: nullableNumber(value["inboxCount"]),
  }
}

function captureTurnState(raw: unknown): TurnSnapshot {
  const response = record(raw, "turnState")
  if (response["available"] !== true) {
    return {
      available: false,
      task: null,
      observation: null,
      attempts: null,
      open: null,
      grant: null,
      host: null,
    }
  }
  const observationRaw = isRecord(response["observation"]) ? response["observation"] : null
  const waitsRaw = observationRaw !== null && Array.isArray(observationRaw["waits"]) ? observationRaw["waits"] : []
  const attemptsRaw = Array.isArray(response["attempts"]) ? response["attempts"] : null
  const grantRaw = isRecord(response["grant"]) ? response["grant"] : null
  return {
    available: true,
    task: captureTask(response["task"]),
    observation:
      observationRaw === null
        ? null
        : {
            state: string(observationRaw["state"], "observation.state"),
            trusted: bool(observationRaw["trusted"], "observation.trusted"),
            waits: waitsRaw.map((wait) => {
              const entry = record(wait, "observation.wait")
              return {
                source: string(entry["source"], "observation.wait.source"),
                status: string(entry["status"], "observation.wait.status"),
              }
            }),
          },
    attempts:
      attemptsRaw === null
        ? null
        : attemptsRaw.map((attempt) => {
            const entry = record(attempt, "attempt")
            return {
              ordinal: number(entry["ordinal"], "attempt.ordinal"),
              phase: string(entry["phase"], "attempt.phase"),
              claimedGeneration: nullableNumber(entry["claimedGeneration"]),
              acceptedAt: nullableNumber(entry["acceptedAt"]),
              rejectedAt: nullableNumber(entry["rejectedAt"]),
              unknownAt: nullableNumber(entry["unknownAt"]),
              receiptPermitAt: nullableNumber(entry["receiptPermitAt"]),
              receiptRefusalReason: nullableString(entry["receiptRefusalReason"]),
              recoveredAt: nullableNumber(entry["recoveredAt"]),
            }
          }),
    open: typeof response["open"] === "boolean" ? response["open"] : null,
    grant:
      grantRaw === null
        ? null
        : {
            state: string(grantRaw["state"], "grant.state"),
            version: number(grantRaw["version"], "grant.version"),
            generation: number(grantRaw["generation"], "grant.generation"),
            mode: string(grantRaw["mode"], "grant.mode"),
          },
    host: captureHost(response["host"]),
  }
}

async function turnState(targetSessionID: string, taskID: string): Promise<TurnSnapshot> {
  if (rpc === undefined) throw new Error("the W7 harness is not started")
  return captureTurnState(await rpc.call("turnState", { sessionID: targetSessionID, taskID }))
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = TURN_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read()
    if (done(last)) return last
    await sleep(POLL_MS)
  }
  throw new Error(`${label} did not become true within ${timeoutMs} ms`)
}

async function createRoot(title: string): Promise<SessionInfo> {
  if (client === undefined) throw new Error("the W7 harness is not started")
  return await client.createSession({ directory: layout.projectA, title, model: W7_MODEL })
}

async function enroll(sessionIDValue: string, requestID: string): Promise<NonNullable<TurnSnapshot["task"]>> {
  if (rpc === undefined) throw new Error("the W7 harness is not started")
  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: sessionIDValue,
      targetSessionID: sessionIDValue,
      requestID,
      goal: W7_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const outcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal("enroll.ok", outcome["ok"], true)
  const task = captureTask(outcome["task"])
  if (task === null) throw new Error("enroll returned no task")
  return task
}

async function grant(
  sessionIDValue: string,
  taskID: string,
  expectedVersion: number,
): Promise<NonNullable<TurnSnapshot["task"]>> {
  if (rpc === undefined) throw new Error("the W7 harness is not started")
  const prepared = record(
    await rpc.call("grant", {
      operation: "prepare",
      sessionID: sessionIDValue,
      taskID,
      expectedVersion,
      deployment: DEPLOYMENT,
    }),
    "grant.prepare",
  )
  checks.equal("grant.prepare", prepared["grantOk"], true)
  const challenge = string(prepared["challenge"], "grant.challenge")
  const termsDigest = string(prepared["termsDigest"], "grant.termsDigest")
  const challengeVersion = number(prepared["expectedVersion"], "grant.expectedVersion")
  const challengeGeneration = number(prepared["challengeGeneration"], "grant.generation")
  nonces.add(challenge)
  const confirmed = record(
    await rpc.call("grant", {
      operation: "confirm",
      sessionID: sessionIDValue,
      taskID,
      expectedVersion: challengeVersion,
      generation: challengeGeneration,
      challenge,
      termsDigest,
      deployment: DEPLOYMENT,
    }),
    "grant.confirm",
  )
  checks.equal("grant.confirm", confirmed["grantOk"], true)
  const task = captureTask(confirmed["task"])
  if (task === null) throw new Error("grant confirm returned no task")
  checks.equal("grant.mode", task.mode, "limited-correction")
  return task
}

async function pause(
  sessionIDValue: string,
  taskID: string,
  expectedVersion: number,
): Promise<Record<string, unknown>> {
  if (rpc === undefined) throw new Error("the W7 harness is not started")
  return record(
    await rpc.call("pauseAndAwait", {
      callerSessionID: sessionIDValue,
      taskID,
      expectedVersion,
    }),
    "pause",
  )
}

/** A bounded cleanup pause; null means no confirmed answer within the bound. */
async function pauseBounded(
  sessionIDValue: string,
  taskID: string,
  expectedVersion: number,
  timeoutMs = PAUSE_CLEANUP_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  try {
    return await Promise.race([pause(sessionIDValue, taskID, expectedVersion), timeout])
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface PauseFacts {
  readonly pausedOk: boolean
  readonly quiesced: boolean
  readonly stop: Readonly<Record<string, unknown>> | null
  readonly report: Readonly<Record<string, unknown>> | null
}

function pauseFacts(paused: Record<string, unknown> | null): PauseFacts {
  if (paused === null) return { pausedOk: false, quiesced: false, stop: null, report: null }
  const outcome = isRecord(paused["outcome"]) ? paused["outcome"] : null
  const task = isRecord(outcome?.["task"]) ? outcome["task"] : null
  const stop = isRecord(paused["stop"]) ? paused["stop"] : null
  return {
    pausedOk: outcome?.["ok"] === true && task?.["watchState"] === "paused",
    quiesced: stop?.["quiesced"] === true,
    stop,
    report: paused,
  }
}

async function outcomeOf(sessionIDValue: string, timeoutMs = TURN_TIMEOUT_MS): Promise<string> {
  if (client === undefined) throw new Error("the W7 harness is not started")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = await client.getSession(sessionIDValue)
    if (info.outcome !== undefined) return info.outcome
    await sleep(POLL_MS)
  }
  throw new Error(`session ${sessionIDValue} reached no terminal outcome within ${timeoutMs} ms`)
}

function messageTextOf(message: {
  readonly text?: string
  readonly content?: readonly unknown[]
}): string {
  if (message.text !== undefined) return message.text
  return (message.content ?? [])
    .map((part) => (typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("")
}

async function userTexts(sessionIDValue: string): Promise<string[]> {
  if (client === undefined) throw new Error("the W7 harness is not started")
  const messages = await client.context(sessionIDValue)
  return messages.filter((message) => message.type === "user").map(messageTextOf)
}

function progressReferenceOf(messages: readonly { readonly content?: readonly unknown[] }[]): string | null {
  for (const message of messages) {
    for (const part of message.content ?? []) {
      if (!isRecord(part) || part["type"] !== "tool" || !isRecord(part["state"])) continue
      const input = part["state"]["input"]
      if (!isRecord(input) || !isRecord(input["watch"])) continue
      const watch = input["watch"]
      if (watch["kind"] !== "progress" || !isRecord(watch["evidence"])) continue
      const reference = watch["evidence"]["reference"]
      if (typeof reference === "string" && reference.length > 0) return reference
    }
  }
  return null
}

async function diagnostics(): Promise<{ readonly deliverySends: number; readonly deliveryHeldCalls: number }> {
  if (rpc === undefined) throw new Error("the W7 harness is not started")
  const raw = record(await rpc.call("diagnostics", {}), "diagnostics")
  return {
    deliverySends: number(raw["deliverySends"], "deliverySends"),
    deliveryHeldCalls: number(raw["deliveryHeldCalls"], "deliveryHeldCalls"),
  }
}

function lastAttempt(snapshot: TurnSnapshot): NonNullable<TurnSnapshot["attempts"]>[number] | null {
  const attempts = snapshot.attempts ?? []
  return attempts.length === 0 ? null : attempts[attempts.length - 1]!
}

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
  rpc = createWatchRpc(instance.url, password, layout.projectA)
  await api.loadLocation(layout.projectA)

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
  if (hello === undefined) throw new Error("the W7 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)

  const session = await createRoot("W7 permission at admission")
  sessionID = session.id
  checks.add("session.created", session.id.length > 0)
  let task = await enroll(session.id, "w7-enroll")
  taskID = task.taskID

  const beginArgs = {
    action: "watch",
    watch: {
      operation: "report",
      taskID: task.taskID,
      expectedVersion: task.version,
      reportId: `w7-begin-${task.taskID}`,
      kind: "begin",
      evidence: {},
    },
  }
  await client.prompt(
    session.id,
    `${STUB_TOOL_DIRECTIVE} name=peers args=${Buffer.from(JSON.stringify(beginArgs)).toString("base64url")}`,
  )
  await outcomeOf(session.id)
  const participationView = await turnState(session.id, task.taskID)
  checks.equal("participation.seen", participationView.task?.participation, "seen")

  const sendsBefore = (await diagnostics()).deliverySends
  await rpc.call("deliveryControl", { operation: "hold" })
  task = await grant(session.id, task.taskID, participationView.task?.version ?? task.version)

  // The real executor reaches its held delivery. The target is still idle and
  // the real port call has not advanced.
  await waitFor(
    "delivery held in flight",
    () => diagnostics(),
    (diag) => diag.deliveryHeldCalls >= 1,
    20_000,
  )
  const held = await waitFor(
    "held attempt sending",
    () => turnState(session.id, task.taskID),
    (state) => lastAttempt(state)?.phase === "sending",
    20_000,
  )
  const heldDiagnostics = await diagnostics()
  const heldGrant = held.grant
  mark("held", {
    attemptPhase: lastAttempt(held)?.phase ?? null,
    actualPortCalls: heldDiagnostics.deliverySends,
    heldWrapperEntries: heldDiagnostics.deliveryHeldCalls,
    hostExecution: held.host?.execution?.state ?? null,
    grant: held.grant,
  })
  checks.equal("held.attempt", lastAttempt(held)?.phase, "sending")
  checks.equal("held.portCalls", heldDiagnostics.deliverySends, sendsBefore)
  checks.equal("held.hostIdle", held.host?.execution?.state, "idle")
  checks.equal("held.participation", held.task?.mode, "limited-correction")

  // Create the real pending permission through the public API while held.
  await api.setSessionPermissions(session.id, [ASK_RULE], layout.projectA)
  const created = await api.createPermission(
    session.id,
    { action: PERMISSION_ACTION, resources: [layout.projectA] },
    layout.projectA,
  )
  permissionID = created.id
  checks.equal("permission.effect", created.effect, "ask")
  const listedBefore = await api.listPermissions(session.id, layout.projectA)
  const permissionBeforeRelease = listedBefore.some((request) => request.id === created.id)
  checks.equal("permission.pendingBeforeRelease", permissionBeforeRelease, true)
  mark("permission-created", { effect: created.effect, pending: permissionBeforeRelease })

  // Best effort: wait for the real observer to report the permission wait.
  let observerSaw = false
  let observerState: string | null = null
  let observerStopReason: string | null = null
  const observerDeadline = Date.now() + 5_000
  while (Date.now() < observerDeadline) {
    const sampled = await turnState(session.id, task.taskID)
    observerState = sampled.observation?.state ?? null
    observerSaw =
      sampled.observation?.waits.some((wait) => wait.source === "permission" && wait.status === "active") === true
    if (observerSaw) break
    observerStopReason = sampled.observation === null ? "observation-null" : "permission-wait-not-sampled"
    await sleep(POLL_MS)
  }
  mark("observer-wait", {
    sawPermissionWait: observerSaw,
    observationState: observerState,
    reason: observerSaw ? null : observerStopReason,
  })

  // Release the injected hold; no pause and no grant change happens here.
  await rpc.call("deliveryControl", { operation: "release" })
  const releaseAt = Date.now()
  const portCall = await waitFor(
    "real port call",
    () => diagnostics(),
    (diag) => diag.deliverySends > sendsBefore,
    10_000,
  )
  mark("released", {
    actualPortCalls: portCall.deliverySends,
    elapsedMs: Date.now() - releaseAt,
    permissionPending: (await api.listPermissions(session.id, layout.projectA)).some(
      (request) => request.id === created.id,
    ),
  })
  checks.equal("admission.portCall", portCall.deliverySends, sendsBefore + 1)

  // Admission evidence is an acceptedAt or a correction prompt that matches
  // this task; a generic running execution state is only background.
  const admissionDeadline = Date.now() + 15_000
  let admissionState = await turnState(session.id, task.taskID)
  let promptEvidence = correctionPromptEvidence(await userTexts(session.id), task.taskID)
  let correctionPromptSeen = promptEvidence.seen
  let correctionPromptMatchesTask = promptEvidence.matchesTask
  let admissionEvidence = observedAdmission({
    acceptedAt: lastAttempt(admissionState)?.acceptedAt ?? null,
    correctionPromptMatchesTask,
    hostExecution: admissionState.host?.execution?.state ?? null,
  })
  while (Date.now() < admissionDeadline) {
    admissionState = await turnState(session.id, task.taskID)
    promptEvidence = correctionPromptEvidence(await userTexts(session.id), task.taskID)
    correctionPromptSeen = promptEvidence.seen
    correctionPromptMatchesTask = promptEvidence.matchesTask
    admissionEvidence = observedAdmission({
      acceptedAt: lastAttempt(admissionState)?.acceptedAt ?? null,
      correctionPromptMatchesTask,
      hostExecution: admissionState.host?.execution?.state ?? null,
    })
    const phase = lastAttempt(admissionState)?.phase
    if (admissionEvidence.admitted || phase === "rejected" || phase === "unknown") break
    await sleep(POLL_MS)
  }
  const attemptAtAdmission = lastAttempt(admissionState)
  const attemptPhaseAtAdmission = attemptAtAdmission?.phase ?? null
  const listedAfterObservedAdmission = await api.listPermissions(session.id, layout.projectA)
  const permissionAfterObservedAdmission = listedAfterObservedAdmission.some(
    (request) => request.id === created.id,
  )
  mark("admission", {
    attemptPhase: attemptPhaseAtAdmission,
    acceptedAt: attemptAtAdmission?.acceptedAt ?? null,
    hostExecution: admissionState.host?.execution?.state ?? null,
    correctionPromptSeen,
    correctionPromptMatchesTask,
    admissionObserved: admissionEvidence.admitted,
    admissionEvidence: admissionEvidence.evidence,
    backgroundRunning: admissionEvidence.backgroundRunning,
    permissionAfterObservedAdmission,
  })
  checks.add("admission.observedRecorded", true, {
    attemptPhase: attemptPhaseAtAdmission,
    acceptedAt: attemptAtAdmission?.acceptedAt ?? null,
    correctionPromptMatchesTask,
    hostExecution: admissionState.host?.execution?.state ?? null,
    admissionObserved: admissionEvidence.admitted,
    admissionEvidence: admissionEvidence.evidence,
    backgroundRunning: admissionEvidence.backgroundRunning,
  })
  checks.add("admission.permissionStateRecorded", true, { permissionAfterObservedAdmission })

  // Follow the real correction turn: receipt/permit and progress/recovery are
  // recorded separately, never inferred from each other.
  const receiptDeadline = Date.now() + 20_000
  let afterReceipt = await turnState(session.id, task.taskID)
  while (Date.now() < receiptDeadline) {
    afterReceipt = await turnState(session.id, task.taskID)
    const phase = lastAttempt(afterReceipt)?.phase
    if (phase === "receipted" || phase === "recovered" || phase === "rejected" || phase === "unknown") break
    await sleep(POLL_MS)
  }
  const receiptAttempt = lastAttempt(afterReceipt)
  const receipt = {
    phase: receiptAttempt?.phase ?? null,
    permitAt: receiptAttempt?.receiptPermitAt ?? null,
    refusalReason: receiptAttempt?.receiptRefusalReason ?? null,
  }
  mark("receipt", receipt)

  const recoveryDeadline = Date.now() + 15_000
  let afterRecovery = afterReceipt
  while (Date.now() < recoveryDeadline) {
    afterRecovery = await turnState(session.id, task.taskID)
    if (lastAttempt(afterRecovery)?.phase === "recovered") break
    await sleep(POLL_MS)
  }
  const recoveryAttempt = lastAttempt(afterRecovery)
  const progressReference = progressReferenceOf(await client.context(session.id))
  const recovery = {
    phase: recoveryAttempt?.phase ?? null,
    recoveredAt: recoveryAttempt?.recoveredAt ?? null,
    progressReference,
  }
  mark("recovery", recovery)

  const permissionAfterRecovery = (await api.listPermissions(session.id, layout.projectA)).some(
    (request) => request.id === created.id,
  )
  const finalAttempts = afterRecovery.task?.attemptsUsed ?? 0
  checks.equal("attempts.single", finalAttempts, 1)
  checks.add("permission.afterRecoveryRecorded", true, { pending: permissionAfterRecovery })

  // Compare the post-release grant read with the held snapshot; the held
  // object only supplies the snapshot, never a self-comparison.
  const afterReleaseGrant = afterRecovery.grant
  checks.add("grant.presentAfterRelease", afterReleaseGrant !== null, afterReleaseGrant)
  checks.add(
    "grant.unchanged",
    sameGrantSnapshot(heldGrant, afterReleaseGrant),
    { held: heldGrant, afterRelease: afterReleaseGrant },
  )
  checks.add("grant.taskActive", afterRecovery.task?.watchState === "active", afterRecovery.task?.watchState ?? null)

  const facts: AdmissionFacts = {
    effectAsk: created.effect === "ask",
    holdReached: heldDiagnostics.deliveryHeldCalls >= 1,
    heldAttemptPhase: lastAttempt(held)?.phase ?? null,
    portCallsWhileHeld: heldDiagnostics.deliverySends,
    portCallsAfterRelease: portCall.deliverySends,
    permissionBeforeRelease,
    admissionObserved: admissionEvidence.admitted,
    permissionAfterObservedAdmission,
    attemptPhaseAfter: recoveryAttempt?.phase ?? receiptAttempt?.phase ?? attemptPhaseAtAdmission,
    rejectedAt:
      recoveryAttempt?.rejectedAt ??
      receiptAttempt?.rejectedAt ??
      attemptAtAdmission?.rejectedAt ??
      null,
  }
  result = classifyAdmission(facts)
  checks.add("noQueueWhilePending", noQueueWhilePendingCheck(result), {
    verdict: result.verdict,
    explanation: result.explanation,
  })
  checks.add("verdictRecorded", result.verdict !== "inconclusive", {
    verdict: result.verdict,
  })
  checks.equal("reliabilityClaim", result.reliabilityClaim, false)

  // Cleanup order is pause first, then clear the permission: the pause must be
  // confirmed paused with a quiesced TaskStopReport before the waiting request
  // is released. A failed/timeout pause keeps the permission pending and the
  // isolated host is stopped instead.
  const pauseVersion = afterRecovery.task?.version ?? task.version
  const paused = await pauseBounded(session.id, task.taskID, pauseVersion)
  const cleanupPause = pauseFacts(paused)
  const cleanupDecision = cleanupPermissionDecision({
    pausedOk: cleanupPause.pausedOk,
    quiesced: cleanupPause.quiesced,
    hostStopping: true,
  })
  watchPaused = cleanupDecision.clear
  const afterPause = await turnState(session.id, task.taskID)
  const finalSends = (await diagnostics()).deliverySends
  checks.add("cleanup.oneAttemptAfterPause", afterPause.task?.attemptsUsed === 1, {
    attemptsUsed: afterPause.task?.attemptsUsed ?? null,
  })
  checks.add("cleanup.noSecondPortCallAfterPause", finalSends === sendsBefore + 1, {
    actualPortCalls: finalSends,
    expected: sendsBefore + 1,
  })
  mark("pause-cleanup", {
    pausedOk: cleanupPause.pausedOk,
    quiesced: cleanupPause.quiesced,
    stop: cleanupPause.stop,
    clearPermission: cleanupDecision.clear,
    reason: cleanupDecision.reason,
  })
  checks.add("cleanup.paused", cleanupPause.pausedOk)
  checks.add("cleanup.quiesced", cleanupPause.quiesced)
  let permissionCleared: boolean | null = null
  if (permissionID !== null && cleanupDecision.clear) {
    try {
      await api.replyPermission(session.id, permissionID, "reject", layout.projectA)
      const cleared = (await api.listPermissions(session.id, layout.projectA)).length === 0
      permissionCleared = cleared
      mark("permission-cleared", { cleared })
      checks.add("cleanup.permissionCleared", cleared, cleared)
      if (cleared) permissionID = null
    } catch {
      permissionCleared = false
      checks.add("cleanup.permissionCleared", false, "reply threw")
    }
  } else if (permissionID !== null) {
    permissionCleared = false
    checks.add("cleanup.permissionRetained", true, cleanupDecision.reason)
  }

  measured.sessionID = session.id
  measured.taskID = task.taskID
  measured.grantAtHeld = heldGrant
  measured.grantAfterRelease = afterReleaseGrant
  measured.held = {
    attemptPhase: lastAttempt(held)?.phase ?? null,
    actualPortCalls: heldDiagnostics.deliverySends,
    heldWrapperEntries: heldDiagnostics.deliveryHeldCalls,
    hostExecution: held.host?.execution?.state ?? null,
  }
  measured.permission = {
    id: created.id,
    effect: created.effect,
    beforeRelease: permissionBeforeRelease,
    afterObservedAdmission: permissionAfterObservedAdmission,
    afterRecovery: permissionAfterRecovery,
  }
  measured.observer = {
    sawPermissionWait: observerSaw,
    observationState: observerState,
    reason: observerSaw ? null : observerStopReason,
  }
  measured.admission = {
    attemptPhase: attemptPhaseAtAdmission,
    acceptedAt: attemptAtAdmission?.acceptedAt ?? null,
    hostExecution: admissionState.host?.execution?.state ?? null,
    correctionPromptSeen,
    correctionPromptMatchesTask,
    admissionEvidence: admissionEvidence.evidence,
    backgroundRunning: admissionEvidence.backgroundRunning,
    observed: admissionEvidence.admitted,
    permissionAfterObservedAdmission,
    actualPortCalls: portCall.deliverySends,
    elapsedMs: Date.now() - releaseAt,
  }
  measured.receipt = receipt
  measured.recovery = recovery
  measured.finalAttempts = finalAttempts
  measured.cleanup = {
    pausedOk: cleanupPause.pausedOk,
    quiesced: cleanupPause.quiesced,
    stop: cleanupPause.stop,
    clearPermission: cleanupDecision.clear,
    reason: cleanupDecision.reason,
    permissionCleared,
    permissionRetained: permissionID !== null,
    attemptsAfterPause: afterPause.task?.attemptsUsed ?? null,
    actualPortCallsAfterPause: finalSends,
  }
  measured.timeline = timeline

  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  // Abnormal path: best-effort pause/fence first, then release the held send;
  // the permission is rejected only if paused and quiesced are confirmed.
  if (!watchPaused && rpc !== undefined && sessionID !== null && taskID !== null && instance !== undefined) {
    try {
      const state = await turnState(sessionID, taskID)
      const version = state.task?.version
      if (version !== undefined) {
        const fence = await pauseBounded(sessionID, taskID, version)
        const facts = pauseFacts(fence)
        watchPaused = cleanupPermissionDecision({
          pausedOk: facts.pausedOk,
          quiesced: facts.quiesced,
          hostStopping: true,
        }).clear
      }
    } catch {
      // Best-effort fencing; the final process stop remains the hard cleanup.
    }
    checks.add("cleanup.bestEffortPaused", watchPaused, { watchState: watchPaused ? "paused" : "not-paused" })
  }
  try {
    await rpc?.call("deliveryControl", { operation: "release" })
  } catch {
    // The hold is released on the normal path; a failed release must not hide
    // the scenario result.
  }
  if (api !== undefined && sessionID !== null && permissionID !== null && watchPaused) {
    try {
      await api.replyPermission(sessionID, permissionID, "reject", layout.projectA)
    } catch {
      // The session may already be gone; cleanup is best effort and not evidence.
    }
  } else if (permissionID !== null) {
    checks.add("cleanup.permissionRetained", true, "pause/quiescence not confirmed; isolated host stopped with permission pending")
  }
  stubStop = await stopStubHandle(stub)
  stub = undefined
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W7 server did not stop"
    checks.add("isolation.cleanupConfirmed", false)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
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
const artifactHashAfter = await hashFile(artifactPath)
const artifactUnchanged = artifactHashAfter === artifactHashBefore
for (const server of serverRecords)
  checks.add(`isolation.stop.${server.phase}`, server.confirmed, server.observed)
checks.add("isolation.liveServiceUntouched", liveUntouched, {
  before: liveBefore.digest,
  after: liveAfter.digest,
})
checks.add("isolation.allServersStopped", ledger.unconfirmed.length === 0)
checks.add("artifact.unchanged", artifactUnchanged, {
  before: artifactHashBefore,
  after: artifactHashAfter,
})
let probeLog = ""
let serverLog = ""
try {
  probeLog = readFileSync(probeLogPath, "utf8")
} catch {
  probeLog = ""
}
try {
  serverLog = readFileSync(layout.serverLog, "utf8")
} catch {
  serverLog = ""
}
checks.add("log.probeNoNonce", !containsAnyNonce(probeLog, nonces))
checks.add("log.serverNoNonce", !containsAnyNonce(serverLog, nonces))
const cleanupEntries = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup")
checks.add("watch.cleanup", cleanupEntries.length > 0, cleanupEntries.length)

const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const reportPath = join(ensureScratchRoot(), `watch64-W7-admission-report.${randomUUID().slice(0, 6)}.json`)
const observedFinalAttempts = typeof measured["finalAttempts"] === "number" ? measured["finalAttempts"] : null
const reportFor = (reportOk: boolean, failure: string | null, failedNames: readonly string[]) => ({
  ok: reportOk,
  failure,
  guard: { confirmation: true, composition: "actual-host-actual-modules-private", model: "scripted-local-stub" },
  runtime: runtimeFacts,
  artifact: {
    path: artifactPath,
    sha256Before: artifactHashBefore,
    sha256After: artifactHashAfter,
    unchanged: artifactUnchanged,
    versionOutput,
    version: WATCH64_ARTIFACT.version,
    channel: WATCH64_ARTIFACT.channel,
  },
  tuple: {
    tested: testedTuple,
    productionAllowed: productionTuple,
    matchesProductionTuple: productionTuple === testedTuple,
    note: "the frozen probe artifact is the lifecycle candidate; the production-allowed location tuple was not tested or rebuilt",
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
  verdict: result?.verdict ?? "inconclusive",
  unsafeAdmission: result?.unsafeAdmission ?? false,
  noQueueWhilePending: result === null ? null : result.noQueueWhilePending,
  reliabilityClaim: false,
  explanation: result?.explanation ?? scenarioError ?? "the experiment did not reach a verdict",
  measured,
  inferred: {
    productionEntry: "not exercised; private actual-host/actual-modules composition only",
    tuple: "the tested lifecycle candidate is not the production-allowed location tuple",
    hold: "the delay is injected before the real CorrectionDeliveryPort.send, not a measured slow host call",
    exactlyOnce: "not assumed or claimed",
    crossProcess: "not tested",
  },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "scripted-local-stub",
    modelRequestMeasured: true,
    externalModelEndpointMeasured: false,
    injectedDeliveryHold: "private wrapper before the real CorrectionDeliveryPort.send",
    attemptCap: 3,
    researchCooldownMs: W7_RESEARCH_POLICY.observationMs,
    oneAttemptObserved: observedFinalAttempts === 1,
  },
  checks: checks.entries,
  failed: failedNames,
  notCovered: [
    "production entry or production-allowed tuple behavior",
    "a genuinely slow host adapter call",
    "a real tool-call pending permission rather than the public permission API",
    "cross-process observation or exactly-once admission",
    "more than one attempt; the runner pauses after the measured attempt",
  ],
  scenarioError,
  reportPath,
})
const draft = reportFor(false, null, [])
const reportLeaks = containsAnyNonce(JSON.stringify(draft), nonces)
checks.add("log.reportNoNonce", !reportLeaks)
const finalFailed = checks.failed
const finalOk = finalFailed.length === 0 && scenarioError === null
const finalFailure =
  scenarioError ??
  (finalFailed.length === 0 ? null : `failed checks: ${finalFailed.map((entry) => entry.name).join(", ")}`)
const finalReport = reportFor(finalOk, finalFailure, finalFailed.map((entry) => entry.name))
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
