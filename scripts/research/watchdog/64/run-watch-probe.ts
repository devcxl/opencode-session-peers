/**
 * W1 isolated watch-host probe: actual host + actual watchdog modules.
 *
 * The private watch plugin is not the production entry. It imports the
 * committed host ports and watchdog modules; this runner supplies the isolated
 * scratch host, creates only two idle sessions, and drives the private RPC.
 * It never prompts, generates, interrupts, steers, starts a model or restarts a
 * live service.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog/64/run-watch-probe.ts
 */

import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { readLiveService, MISSING } from "../../../harness/isolation.ts"
import { prepareScratch, sleep, startInstance, type InstanceHandle } from "../../../harness/instance.ts"
import { candidateLayout } from "../61/candidate-layout.ts"
import { defaultScratchRoot, serviceJsonPath } from "../../../harness/paths.ts"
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
import { createHostApi } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import {
  captureRecoveryFacts,
  captureRuntimeFacts,
  captureSnapshotSummaries,
  snapshotMismatchSuspected,
  type RecoveryFacts,
  type SafeEvidenceFacts,
  type SafeReadCounts,
  type SafeRuntimeFacts,
  type SafeSnapshotSummary,
} from "./safe-facts.ts"
import { createWatchRpc, type WatchRpc } from "./watch-rpc.ts"
import { W1_CANDIDATE_TUPLE } from "./watch-plugin/protocol.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const W1_GOAL = "W1 ordinary watch goal"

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
    execFileSync(artifactPath, ["--version"], {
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
    requires: ["hello.ok", "enroll.ok", "hello.appName", "hello.appVersion", "hello.platform", "hello.arch"],
  },
  {
    name: "ordinary pause reached actual quiesced proof",
    group: "watch",
    prefixes: ["pause."],
    requires: ["pause.quiesced"],
  },
  {
    name: "ordinary control-only task is not-started and idle",
    group: "watch",
    prefixes: ["task."],
    requires: ["task.beforeState", "task.afterState", "task.idle", "task.attemptsZero"],
  },
  {
    name: "candidate factory fresh evidence and typed recovery prepare/confirm",
    group: "watch",
    prefixes: ["recovery."],
    requires: [
      "recovery.view",
      "recovery.view.evidencePort",
      "recovery.view.refusalFacts",
      "recovery.prepare",
      "recovery.confirm",
      "recovery.prepare.evidencePort",
      "recovery.prepare.refusalFacts",
      "recovery.confirm.evidencePort",
      "recovery.confirm.refusalFacts",
      "recovery.prepare.snapshots",
      "recovery.prepare.permissions",
      "recovery.prepare.asks",
      "recovery.confirm.snapshots",
      "recovery.confirm.permissions",
      "recovery.confirm.asks",
    ],
  },
  {
    name: "new generation, old finalizer rejection and no extra queue",
    group: "watch",
    prefixes: ["generation.", "queue.", "inbox."],
    requires: [
      "generation.new",
      "version.exact",
      "generation.taskID",
      "generation.target",
      "generation.ownership",
      "generation.attempts",
      "generation.review.oldOwner",
      "generation.review.newOwner",
      "generation.observerBefore",
      "generation.observerAfter",
      "queue.zero",
      "inbox.unchanged",
    ],
  },
  {
    name: "live service registry untouched",
    group: "isolation",
    prefixes: ["isolation."],
    requires: ["isolation.liveServiceUntouched", "isolation.allServersStopped"],
  },
]
const notCovered = [
  "real running-session pause/quiescence: the W1 task is not-started/idle with no business turn",
  "real ask/reply plugin actions: W1 uses the actual empty ask/reply stores",
  "permission/form pending and clear matrix: public HTTP entries exist, but W2",
  "retry, execution starting/running/suspended, blocked-init abort and subscriber count",
  "revoke pending, cross-owner transfer and scope/boot negative variants",
  "production recovery wiring, whitelist/tuple support and full #64 recovery",
]

const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-watch-"))
const layout = candidateLayout(scratchRoot, "watch", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [WATCH_PLUGIN_DIR] })
const probeLogPath = join(layout.root, "watch-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

interface SafeFacts {
  readonly runtime: SafeRuntimeFacts | null
  readonly taskID: string | null
  readonly pausedGeneration: number | null
  readonly newGeneration: number | null
  readonly stop: Readonly<Record<string, unknown>> | null
  /** Captured before any challenge check, so a null nonce cannot hide a refusal. */
  readonly view: RecoveryFacts | null
  readonly prepare: RecoveryFacts | null
  readonly confirm: RecoveryFacts | null
  /** Reported only when the evidence reason can discriminate `snapshot-mismatch`. */
  readonly viewSnapshots: readonly SafeSnapshotSummary[] | null
  readonly prepareSnapshots: readonly SafeSnapshotSummary[] | null
  readonly confirmSnapshots: readonly SafeSnapshotSummary[] | null
  readonly prepareEvidence: SafeEvidenceFacts | null
  readonly confirmEvidence: SafeEvidenceFacts | null
  readonly reads: SafeReadCounts | null
  readonly oldFinalizer: Readonly<Record<string, unknown>> | null
  readonly observerBefore: Readonly<Record<string, unknown>> | null
  readonly observerAfter: Readonly<Record<string, unknown>> | null
  readonly deliverySends: number | null
}

let instance: InstanceHandle | undefined
let rpc: WatchRpc | undefined
let scenarioError: string | null = null
let watchCompleted = false
let sensitiveChallenge: string | null = null
let runtimeFacts: SafeRuntimeFacts | null = null
let facts: SafeFacts = {
  runtime: null,
  taskID: null,
  pausedGeneration: null,
  newGeneration: null,
  stop: null,
  view: null,
  prepare: null,
  confirm: null,
  viewSnapshots: null,
  prepareSnapshots: null,
  confirmSnapshots: null,
  prepareEvidence: null,
  confirmEvidence: null,
  reads: null,
  oldFinalizer: null,
  observerBefore: null,
  observerAfter: null,
  deliverySends: null,
}
let initiatorID = ""
let bystanderID = ""

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} is not an object`)
  return value as Record<string, unknown>
}
const string = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} is not a non-empty string`)
  return value
}
const number = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} is not a non-negative safe integer`)
  return value
}
const boolean = (value: unknown, label: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${label} is not a boolean`)
  return value
}

try {
  const password = `watch64-${randomUUID()}`
  instance = await startInstance({
    layout,
    password,
    opencodeBin: artifactPath,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    env: baseEnvironment,
  })
  ledger.add("phase-1", instance)
  const api = createHostApi(instance.url, password)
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
    await sleep(100)
  }
  if (hello === undefined) throw new Error("the W1 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  const activationID = string(hello["activationID"], "hello.activationID")
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  facts = { ...facts, runtime: runtimeFacts }
  checks.equal("hello.version", hello["version"], WATCH64_ARTIFACT.version)
  checks.equal("hello.directory", hello["directory"], layout.projectA)
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)
  checks.equal("hello.platform", runtimeFacts.platform, process.platform)
  checks.equal("hello.arch", runtimeFacts.arch, process.arch)
  checks.equal("hello.candidateTuple", W1_CANDIDATE_TUPLE, `cli/${WATCH64_ARTIFACT.version}/linux/x64`)

  const initiator = await api.createSession({ directory: layout.projectA, title: "W1 watch A" })
  const bystander = await api.createSession({ directory: layout.projectA, title: "W1 watch B bystander" })
  initiatorID = initiator.id
  bystanderID = bystander.id
  checks.add("sessions.created", initiatorID.length > 0 && bystanderID.length > 0)

  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: initiatorID,
      targetSessionID: initiatorID,
      requestID: "w1-enroll",
      goal: W1_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const enrollOutcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal("enroll.ok", boolean(enrollOutcome["ok"], "enroll.ok"), true)
  const task = record(enrollOutcome["task"], "enroll.task")
  const taskID = string(task["taskID"], "taskID")
  facts = { ...facts, taskID, pausedGeneration: number(task["generation"], "generation") }
  checks.equal("enroll.target", task["targetSessionID"], initiatorID)
  checks.equal("enroll.state", task["watchState"], "active")

  const paused = record(
    await rpc.call("pauseAndAwait", {
      callerSessionID: initiatorID,
      taskID,
      expectedVersion: number(task["version"], "version"),
    }),
    "pause",
  )
  const pauseOutcome = record(paused["outcome"], "pause.outcome")
  checks.equal("pause.outcome", boolean(pauseOutcome["ok"], "pause.outcome"), true)
  if (paused["stop"] === null) {
    checks.fail("pause.quiesced", "no actual TaskStopReport")
    throw new Error("pause did not produce a TaskStopReport")
  }
  const stop = record(paused["stop"], "pause.stop")
  facts = { ...facts, stop }
  checks.equal("pause.barrier", stop["barrier"], "stored")
  checks.equal("pause.drained", boolean(stop["drained"], "pause.drained"), true)
  checks.equal("pause.timedOut", boolean(stop["timedOut"], "pause.timedOut"), false)
  checks.equal("pause.quiesced", boolean(stop["quiesced"], "pause.quiesced"), true)
  const pausedTask = record(pauseOutcome["task"], "pause.task")
  const pausedGeneration = number(pausedTask["generation"], "paused.generation")
  const pausedVersion = number(pausedTask["version"], "paused.version")
  const pausedAttempts = record(pausedTask["attempts"], "paused.attempts")
  facts = { ...facts, pausedGeneration }
  checks.equal("task.beforeState", pausedTask["taskState"], "not-started")
  checks.equal("task.beforeWatch", pausedTask["watchState"], "paused")
  checks.equal("task.beforeOwner", pausedTask["ownership"], "this-instance")
  checks.equal("task.attemptsZero", pausedAttempts["used"], 0)

  const viewed = record(
    await rpc.call("recovery", {
      operation: "view",
      sessionID: initiatorID,
      taskID,
      mode: "alert",
      intent: "resume-monitoring",
    }),
    "view",
  )
  const viewFacts = captureRecoveryFacts({
    payload: viewed["payload"],
    evidence: viewed["evidence"],
    evidenceMissing: viewed["evidenceMissing"],
    portAvailable: viewed["portAvailable"],
    reads: viewed["reads"],
    runtime: runtimeFacts,
  })
  const viewSnapshots = captureSnapshotSummaries(viewed["snapshots"])
  facts = {
    ...facts,
    view: viewFacts,
    ...(snapshotMismatchSuspected(viewFacts) ? { viewSnapshots } : {}),
  }
  checks.equal("recovery.view", viewFacts.ok, true)
  checks.add("recovery.view.evidencePort", viewFacts.portAvailable)
  checks.add(
    "recovery.view.refusalFacts",
    viewFacts.ok ||
      viewFacts.failure !== null ||
      viewFacts.missingEvidence !== null ||
      viewFacts.evidenceMissing !== null,
  )
  if (!viewFacts.ok) {
    const code =
      viewFacts.failure?.code ?? viewFacts.missingEvidence ?? viewFacts.evidenceMissing ?? "reason-unrecorded"
    const typed = viewFacts.evidenceMissing
    throw new Error(`recovery.view refused: ${code}${typed === null ? "" : ` (${typed})`}`)
  }
  checks.equal("recovery.view.challenge", viewed["challenge"], null)

  const prepared = record(
    await rpc.call("recovery", {
      operation: "prepare",
      sessionID: initiatorID,
      taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion: pausedVersion,
    }),
    "prepare",
  )
  // Capture the refusal facts before touching the challenge: a null nonce on a
  // failed prepare must not mask the real gate.
  const prepareFacts = captureRecoveryFacts({
    payload: prepared["payload"],
    evidence: prepared["evidence"],
    evidenceMissing: prepared["evidenceMissing"],
    portAvailable: prepared["portAvailable"],
    reads: prepared["reads"],
    runtime: runtimeFacts,
  })
  const prepareSnapshots = captureSnapshotSummaries(prepared["snapshots"])
  facts = {
    ...facts,
    prepare: prepareFacts,
    prepareEvidence: prepareFacts.evidence,
    ...(snapshotMismatchSuspected(prepareFacts) ? { prepareSnapshots } : {}),
  }
  checks.equal("recovery.prepare", prepareFacts.ok, true)
  checks.add("recovery.prepare.evidencePort", prepareFacts.portAvailable)
  checks.add(
    "recovery.prepare.refusalFacts",
    prepareFacts.ok ||
      prepareFacts.failure !== null ||
      prepareFacts.missingEvidence !== null ||
      prepareFacts.evidenceMissing !== null,
  )
  if (!prepareFacts.ok) {
    const code =
      prepareFacts.failure?.code ??
      prepareFacts.missingEvidence ??
      prepareFacts.evidenceMissing ??
      "reason-unrecorded"
    const typed = prepareFacts.evidenceMissing
    throw new Error(`recovery.prepare refused: ${code}${typed === null ? "" : ` (${typed})`}`)
  }
  const challenge = string(prepared["challenge"], "prepare.challenge")
  const termsDigest = string(prepared["termsDigest"], "prepare.termsDigest")
  sensitiveChallenge = challenge
  checks.add("recovery.prepare.challenge", challenge.length > 0)
  checks.add("recovery.prepare.terms", termsDigest.length > 0)
  const prepareEvidence = prepareFacts.evidence
  checks.equal("recovery.prepare.evidence", prepareEvidence?.kind, "stable")
  checks.equal("task.idle", prepareEvidence?.executionState, "idle")
  const prepareReads = prepareFacts.reads
  checks.equal("recovery.prepare.snapshots", prepareReads.snapshots, 2)
  checks.equal("recovery.prepare.permissions", prepareReads.permissions, 2)
  checks.equal("recovery.prepare.asks", prepareReads.asks, 2)

  const preparePayload = record(prepared["payload"], "prepare.payload")
  const preparedTask = record(preparePayload["task"], "prepare.task")
  const confirmed = record(
    await rpc.call("recovery", {
      operation: "confirm",
      sessionID: initiatorID,
      taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion: number(preparedTask["version"], "prepare.version"),
      challenge,
      termsDigest,
    }),
    "confirm",
  )
  const confirmFacts = captureRecoveryFacts({
    payload: confirmed["payload"],
    evidence: confirmed["evidence"],
    evidenceMissing: confirmed["evidenceMissing"],
    portAvailable: confirmed["portAvailable"],
    reads: confirmed["reads"],
    runtime: runtimeFacts,
  })
  const confirmSnapshots = captureSnapshotSummaries(confirmed["snapshots"])
  facts = {
    ...facts,
    confirm: confirmFacts,
    confirmEvidence: confirmFacts.evidence,
    ...(snapshotMismatchSuspected(confirmFacts) ? { confirmSnapshots } : {}),
  }
  checks.equal("recovery.confirm", confirmFacts.ok, true)
  checks.add("recovery.confirm.evidencePort", confirmFacts.portAvailable)
  checks.add(
    "recovery.confirm.refusalFacts",
    confirmFacts.ok ||
      confirmFacts.failure !== null ||
      confirmFacts.missingEvidence !== null ||
      confirmFacts.evidenceMissing !== null,
  )
  if (!confirmFacts.ok) {
    const code =
      confirmFacts.failure?.code ??
      confirmFacts.missingEvidence ??
      confirmFacts.evidenceMissing ??
      "reason-unrecorded"
    const typed = confirmFacts.evidenceMissing
    throw new Error(`recovery.confirm refused: ${code}${typed === null ? "" : ` (${typed})`}`)
  }
  const confirmPayload = record(confirmed["payload"], "confirm.payload")
  checks.equal("recovery.confirm.challenge", confirmed["challenge"], null)
  checks.equal("recovery.confirm.terms", confirmed["termsDigest"], null)
  const confirmTask = record(confirmPayload["task"], "confirm.task")
  const newGeneration = number(confirmTask["generation"], "new.generation")
  facts = { ...facts, newGeneration }
  checks.equal("generation.new", newGeneration, pausedGeneration + 1)
  checks.equal("version.exact", number(confirmTask["version"], "new.version"), pausedVersion + 1)
  checks.equal("generation.taskID", confirmTask["taskID"], taskID)
  checks.equal("generation.target", confirmTask["targetSessionID"], initiatorID)
  checks.equal("generation.ownership", confirmTask["ownership"], "this-instance")
  checks.equal("task.afterState", confirmTask["taskState"], "not-started")
  checks.equal("task.afterWatch", confirmTask["watchState"], "active")
  const confirmAttempts = record(confirmTask["attempts"], "confirm.attempts")
  checks.equal("generation.attempts", confirmAttempts["used"], pausedAttempts["used"])
  const confirmReview = record(confirmPayload["review"], "confirm.review")
  checks.equal("generation.review.oldOwner", confirmReview["oldOwnerActivation"], activationID)
  checks.equal("generation.review.newOwner", confirmReview["newOwnerActivation"], activationID)
  const confirmReads = confirmFacts.reads
  checks.equal("recovery.confirm.snapshots", confirmReads.snapshots, 2)
  checks.equal("recovery.confirm.permissions", confirmReads.permissions, 2)
  checks.equal("recovery.confirm.asks", confirmReads.asks, 2)
  const observerBefore = confirmed["observerBefore"] === null ? null : record(confirmed["observerBefore"], "observerBefore")
  const observerAfter = confirmed["observerAfter"] === null ? null : record(confirmed["observerAfter"], "observerAfter")
  checks.add("generation.observerBefore", observerBefore === null || observerBefore["state"] === "unknown")
  checks.add("generation.observerAfter", observerAfter === null || observerAfter["state"] === "unknown")
  const confirmEvidence = confirmFacts.evidence
  checks.equal("recovery.confirm.evidence", confirmEvidence?.kind, "stable")
  checks.equal(
    "inbox.unchanged",
    confirmEvidence?.inboxCursor === prepareEvidence?.inboxCursor &&
      confirmEvidence?.inboxOrdinal === prepareEvidence?.inboxOrdinal,
    true,
  )
  const oldFinalizer = confirmed["oldFinalizer"] === null ? null : record(confirmed["oldFinalizer"], "oldFinalizer")
  facts = { ...facts, oldFinalizer }
  checks.equal("oldFinalizer.rejected", oldFinalizer?.["quiesced"], false)
  checks.add("oldFinalizer.reason", typeof oldFinalizer?.["reason"] === "string" && String(oldFinalizer["reason"]).length > 0)
  facts = { ...facts, reads: confirmReads, observerBefore, observerAfter }

  const diagnostics = record(await rpc.call("diagnostics", {}), "diagnostics")
  const deliverySends = number(diagnostics["deliverySends"], "deliverySends")
  facts = { ...facts, deliverySends }
  checks.equal("queue.zero", deliverySends, 0)
  checks.equal("diagnostics.snapshots", record(diagnostics["counts"], "counts")["snapshots"], 6)
  checks.equal("diagnostics.permissions", record(diagnostics["counts"], "counts")["permissions"], 6)
  checks.equal("diagnostics.asks", record(diagnostics["counts"], "counts")["asks"], 6)
  checks.add("diagnostics.evidencePort", diagnostics["portAvailable"] === true)
  const diagnosticsRuntime = captureRuntimeFacts(diagnostics["runtime"])
  checks.equal("diagnostics.runtime.appName", diagnosticsRuntime?.appName, runtimeFacts?.appName ?? null)
  checks.equal("diagnostics.runtime.appVersion", diagnosticsRuntime?.appVersion, runtimeFacts?.appVersion ?? null)

  const inboxBefore = await api.inbox(initiatorID)
  const bystanderShow = record(await rpc.call("show", { sessionID: bystanderID }), "show.bystander")
  const bystanderOutcome = record(bystanderShow["outcome"], "show.bystander.outcome")
  checks.equal("bystander.noTask", bystanderOutcome["task"], null)
  checks.equal("inbox.empty", inboxBefore, [])

  const logText = readFileSync(probeLogPath, "utf8")
  checks.equal("log.noGoal", logText.includes(W1_GOAL), false)
  checks.equal("log.noChallenge", logText.includes(challenge), false)

  watchCompleted = true
  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W1 server did not stop"
    checks.add("isolation.cleanupConfirmed", false)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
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
try {
  const serverLog = readFileSync(layout.serverLog, "utf8")
  checks.add("log.serverNoChallenge", sensitiveChallenge === null || !serverLog.includes(sensitiveChallenge))
} catch {
  checks.add("log.serverNoChallenge", false, "server log unreadable")
}
const cleanupEntries = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup")
checks.add("watch.cleanup", cleanupEntries.length > 0, cleanupEntries.length)
let cleanupLog = ""
try {
  cleanupLog = readFileSync(probeLogPath, "utf8")
} catch {
  cleanupLog = ""
}
checks.add(
  "watch.cleanup.drained",
  cleanupLog.includes('"kind":"cleanup"') && cleanupLog.includes('"outcome":"drained"'),
)
const completedGroups = new Set<CoverageGroup>(["isolation"])
if (watchCompleted) completedGroups.add("watch")
const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const verified = verifiedCoverage(claims, completedGroups, checks.entries)

const report = {
  ok,
  failure: scenarioError ?? (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`),
  guard: { confirmation: true, composition: "actual-host-actual-modules-private" },
  runtime: runtimeFacts,
  artifact: {
    path: artifactPath,
    sha256: artifactHash,
    versionOutput,
    version: WATCH64_ARTIFACT.version,
    channel: WATCH64_ARTIFACT.channel,
    candidateTuple: W1_CANDIDATE_TUPLE,
  },
  isolation: {
    liveServiceDigestBefore: liveBefore.digest,
    liveServiceDigestAfter: liveAfter.digest,
    liveServiceUntouched: liveUntouched,
    serviceJsonState: liveBefore.digest === MISSING ? "missing" : "present",
    servers: serverRecords,
  },
  resources: {
    scratchRoot,
    database: layout.database,
    probeLog: probeLogPath,
    serverLog: layout.serverLog,
    retained,
  },
  sessions: { initiator: initiatorID, bystander: bystanderID },
  checks: checks.entries,
  failed: failed.map((entry) => entry.name),
  coverage: { planned: claims.map((claim) => claim.name), verified, notCovered },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
  },
  facts,
  scenarioError,
}
console.log(JSON.stringify(report, null, 2))
if (!ok) process.exitCode = 1
if (!retained) rmSync(scratchRoot, { recursive: true, force: true })

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
