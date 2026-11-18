/**
 * W3 isolated child delegation probe: actual host + actual modules.
 *
 * The child is a real one-hop host session created through the frozen public
 * `POST /api/session` with `parentID`. The parent is an ordinary self-enrolled
 * alert task. The source is a real controlled delegation grant; the child is
 * registered through `watch.delegate`, paused through the actual control path,
 * and resumed through the actual child-rebind recovery RPC. No prompt,
 * generation, interrupt, steer or model request is used.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog-64/run-child-probe.ts
 */

import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { readLiveService, MISSING } from "../../harness/isolation.ts"
import { prepareScratch, sleep, startInstance, type InstanceHandle } from "../../harness/instance.ts"
import { candidateLayout } from "../watchdog-61/candidate-layout.ts"
import { defaultScratchRoot, serviceJsonPath } from "../../harness/paths.ts"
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
import { createHostApi, type HostApi } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import {
  captureRecoveryFacts,
  captureRuntimeFacts,
  captureSnapshotSummaries,
  type RecoveryFacts,
  type SafeRuntimeFacts,
  type SafeSnapshotSummary,
} from "./safe-facts.ts"
import { createWatchRpc, type WatchRpc } from "./watch-rpc.ts"
import {
  captureChildInspection,
  captureWaitTask,
  containsAnyNonce,
  redactNonces,
  type SafeChildInspection,
  type SafeWaitTask,
} from "./wait-facts.ts"
import { W1_CANDIDATE_TUPLE } from "./watch-plugin/protocol.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const W3_GOAL = "W3 child delegation probe"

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
    group: "child",
    prefixes: ["hello.", "enroll."],
    requires: ["hello.ok", "enroll.ok", "hello.appName", "hello.appVersion"],
  },
  {
    name: "real one-hop child and controlled delegation grant",
    group: "child",
    prefixes: ["child.create.", "delegation.", "delegate."],
    requires: [
      "child.create.parent",
      "delegation.prepare",
      "delegation.confirm",
      "delegation.grant",
      "delegate.created",
      "delegate.state",
    ],
  },
  {
    name: "child pause reaches actual quiescence",
    group: "child",
    prefixes: ["child.pause."],
    requires: ["child.pause.quiesced", "child.pause.drained", "child.pause.timedOut"],
  },
  {
    name: "child-rebind same-owner resume keeps the parent and source",
    group: "child",
    prefixes: ["child.recovery.", "parent.", "source."],
    requires: [
      "child.recovery.prepare",
      "child.recovery.confirm",
      "child.recovery.generation",
      "parent.unchanged",
      "source.unchanged",
    ],
  },
  {
    name: "old generation proof refused and observer not trusted",
    group: "child",
    prefixes: ["child.oldFinalizer.", "child.observer."],
    requires: ["child.oldFinalizer.rejected", "child.observer.known"],
  },
  {
    name: "live service registry untouched",
    group: "isolation",
    prefixes: ["isolation."],
    requires: ["isolation.liveServiceUntouched", "isolation.allServersStopped"],
  },
]
const notCovered = [
  "parent-cascade and S4b recovery: W3 exercises only the independent child-rebind path",
  "limited-correction, cross-owner transfer and sibling-child matrices",
  "running-session child pause/quiescence: this child is idle, not-started and zero-attempt",
  "permission/form pending for the child task; W2 covers the ordinary wait matrix",
  "production entry, whitelist/tuple support and full #64 recovery",
]

const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-child-"))
const layout = candidateLayout(scratchRoot, "child", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [WATCH_PLUGIN_DIR] })
const probeLogPath = join(layout.root, "child-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

interface ParentState {
  readonly sessionID: string
  readonly taskID: string
  readonly version: number
  readonly generation: number
  readonly attemptsUsed: number
}

interface ChildState {
  readonly sessionID: string
  readonly taskID: string
  readonly version: number
  readonly generation: number
  readonly attemptsUsed: number
}

interface DelegationChallengeFacts {
  readonly generation: number
  readonly expectedVersion: number
  readonly targetSessionID: string
  readonly scopeDirectory: string
  readonly scopePeerScope: string
}

interface CallReport {
  readonly phase: string
  readonly facts: RecoveryFacts
  readonly snapshots: readonly SafeSnapshotSummary[]
}

interface DelegationCallFacts {
  readonly operation: string
  readonly ok: boolean
  readonly failure: { readonly code: string; readonly reason: string } | null
  readonly grant: Record<string, unknown> | null
  readonly task: SafeWaitTask | null
  readonly review: {
    readonly deploymentRequired: boolean
    readonly derivesCorrectionGrant: boolean
  } | null
  readonly challengePresent: boolean
}

let instance: InstanceHandle | undefined
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let projectA = ""
let runtimeFacts: SafeRuntimeFacts | null = null
let scenarioError: string | null = null
let childCompleted = false
const nonces = new Set<string>()
const calls: CallReport[] = []
const inspections: SafeChildInspection[] = []
const observed: {
  parentBefore: SafeWaitTask | null
  parentAfter: SafeWaitTask | null
  childBefore: SafeWaitTask | null
  childAfter: SafeWaitTask | null
  grantBefore: Record<string, unknown> | null
  grantAfter: Record<string, unknown> | null
  scopeDirectory: string | null
  scopePeerScope: string | null
  parentInbox: number | null
  childInbox: number | null
  parentSessionID: string | null
  childSessionID: string | null
  parentTaskID: string | null
  childTaskID: string | null
  delegationPrepare: DelegationCallFacts | null
  delegationConfirm: DelegationCallFacts | null
} = {
  parentBefore: null,
  parentAfter: null,
  childBefore: null,
  childAfter: null,
  grantBefore: null,
  grantAfter: null,
  scopeDirectory: null,
  scopePeerScope: null,
  parentInbox: null,
  childInbox: null,
  parentSessionID: null,
  childSessionID: null,
  parentTaskID: null,
  childTaskID: null,
  delegationPrepare: null,
  delegationConfirm: null,
}

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} is not an object`)
  }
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

function safeTask(value: unknown): SafeWaitTask | null {
  return captureWaitTask(value)
}

function taskOf(value: unknown): SafeWaitTask | null {
  const payload = isRecord(value) ? value["payload"] : null
  return isRecord(payload) ? safeTask(payload["task"]) : null
}

function factsOf(value: unknown, phase: string): CallReport {
  return {
    phase,
    facts: captureRecoveryFacts({
      payload: isRecord(value) ? value["payload"] : null,
      evidence: isRecord(value) ? value["evidence"] : null,
      evidenceMissing: isRecord(value) ? value["evidenceMissing"] : null,
      portAvailable: isRecord(value) ? value["portAvailable"] : false,
      reads: isRecord(value) ? value["reads"] : null,
      runtime: runtimeFacts,
    }),
    snapshots: captureSnapshotSummaries(isRecord(value) ? value["snapshots"] : null),
  }
}

function delegationCallFacts(
  response: Record<string, unknown>,
  operation: string,
): DelegationCallFacts {
  const failure = isRecord(response["failure"]) ? response["failure"] : null
  const review = isRecord(response["review"]) ? response["review"] : null
  return {
    operation,
    ok: response["delegationOk"] === true,
    failure:
      failure === null
        ? null
        : {
            code: typeof failure["code"] === "string" ? failure["code"] : "",
            reason: typeof failure["reason"] === "string" ? failure["reason"] : "",
          },
    grant: isRecord(response["grant"]) ? response["grant"] : null,
    task: safeTask(response["task"]),
    review:
      review === null
        ? null
        : {
            deploymentRequired: review["deploymentRequired"] === true,
            derivesCorrectionGrant: review["derivesCorrectionGrant"] === true,
          },
    challengePresent: isRecord(response["challenge"]),
  }
}

function recoveryFailureCode(value: unknown): string {
  const payload = isRecord(value) ? value : null
  const failure = payload !== null && isRecord(payload["failure"]) ? payload["failure"] : null
  const code = failure !== null && typeof failure["code"] === "string" ? failure["code"] : null
  return code ?? "reason-unrecorded"
}

function challengeOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) && isRecord(value["challenge"]) ? value["challenge"] : null
}

function binding(task: SafeWaitTask | null): string {
  return task === null ? "none" : `${task.version}/${task.generation}/${task.attemptsUsed}/${task.watchState}`
}

async function showTask(sessionID: string, taskID: string): Promise<SafeWaitTask | null> {
  if (rpc === undefined) return null
  const response = record(await rpc.call("show", { sessionID, taskID }), "show")
  return safeTask(record(response["outcome"], "show.outcome")["task"])
}

async function delegationView(
  sessionID: string,
  parentTaskID: string,
): Promise<{ readonly response: Record<string, unknown>; readonly view: Record<string, unknown> }> {
  if (rpc === undefined) return { response: {}, view: {} }
  const response = record(
    await rpc.call("delegation", { operation: "view", sessionID, parentTaskID }),
    "delegation-view",
  )
  return { response, view: isRecord(response["view"]) ? response["view"] : {} }
}

function grantFacts(view: Record<string, unknown>): Record<string, unknown> | null {
  const grants = Array.isArray(view["grants"]) ? view["grants"] : []
  const first = grants.find((entry) => isRecord(entry))
  return isRecord(first) ? first : null
}

function childrenFacts(view: Record<string, unknown>): readonly Record<string, unknown>[] {
  return Array.isArray(view["children"]) ? view["children"].filter(isRecord) : []
}

function childFromView(view: Record<string, unknown>, taskID: string): SafeWaitTask | null {
  const child = childrenFacts(view).find((entry) => entry["taskID"] === taskID)
  return child !== undefined && isRecord(child["task"]) ? captureWaitTask(child["task"]) : null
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
  api = createHostApi(instance.url, password)
  rpc = createWatchRpc(instance.url, password, layout.projectA)
  projectA = layout.projectA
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
    await sleep(100)
  }
  if (hello === undefined) throw new Error("the W3 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)
  checks.equal("hello.candidateTuple", W1_CANDIDATE_TUPLE, `cli/${WATCH64_ARTIFACT.version}/linux/x64`)

  // 1. Parent session and ordinary self-enrolled task. The parent stays active.
  const parentSession = await api.createSession({ directory: projectA, title: "W3 parent" })
  checks.add("sessions.parent", parentSession.id.length > 0)
  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: parentSession.id,
      targetSessionID: parentSession.id,
      requestID: "w3-parent-enroll",
      goal: W3_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const enrollOutcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal("enroll.ok", enrollOutcome["ok"], true)
  const enrolledParent = safeTask(enrollOutcome["task"])
  if (enrolledParent === null) throw new Error("parent enroll returned no task")
  const parent: ParentState = {
    sessionID: parentSession.id,
    taskID: enrolledParent.taskID,
    version: enrolledParent.version,
    generation: enrolledParent.generation,
    attemptsUsed: enrolledParent.attemptsUsed,
  }
  checks.equal("parent.enrolled", enrolledParent.watchState, "active")
  observed.parentSessionID = parent.sessionID
  observed.parentTaskID = parent.taskID

  // 2. Real one-hop child session through the public no-model route.
  const childSession = await api.createSession({
    directory: projectA,
    parentID: parent.sessionID,
    title: "W3 child",
  })
  checks.equal("child.create.parent", childSession.parentID, parent.sessionID)
  checks.equal("child.create.location", childSession.directory, projectA)
  const childLookup = await api.getSession(childSession.id)
  checks.equal("child.create.readback", childLookup.parentID, parent.sessionID)

  // 3. Controlled delegation grant; the nonce stays in harness memory.
  const delegationPrepare = record(
    await rpc.call("delegation", {
      operation: "prepare",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      expectedVersion: parent.version,
      targetSessionID: childSession.id,
      mode: "alert",
    }),
    "delegation-prepare",
  )
  const prepareFacts = delegationCallFacts(delegationPrepare, "prepare")
  observed.delegationPrepare = prepareFacts
  checks.equal("delegation.prepare", prepareFacts.ok, true)
  if (!prepareFacts.ok) {
    throw new Error(`delegation.prepare refused: ${prepareFacts.failure?.code ?? "reason-unrecorded"}`)
  }
  const delegationChallenge = challengeOf(delegationPrepare)
  if (delegationChallenge === null) throw new Error("delegation prepare returned no challenge")
  checks.add("delegation.prepareChallenge", true)
  const delegationNonce = string(delegationChallenge["challenge"], "delegation.challenge")
  nonces.add(delegationNonce)
  const delegationFacts: DelegationChallengeFacts = {
    generation: number(delegationChallenge["generation"], "delegation.generation"),
    expectedVersion: number(delegationChallenge["expectedVersion"], "delegation.expectedVersion"),
    targetSessionID: string(delegationChallenge["targetSessionID"], "delegation.targetSessionID"),
    scopeDirectory: string(delegationChallenge["scopeDirectory"], "delegation.scopeDirectory"),
    scopePeerScope: string(delegationChallenge["scopePeerScope"], "delegation.scopePeerScope"),
  }
  checks.equal("delegation.prepare.target", delegationFacts.targetSessionID, childSession.id)
  checks.equal("delegation.prepare.parentTask", delegationChallenge["parentTaskID"], parent.taskID)
  checks.equal("delegation.prepare.scope", delegationFacts.scopeDirectory, projectA)
  checks.equal("delegation.prepare.generation", delegationFacts.generation, parent.generation)
  checks.equal("delegation.prepare.version", delegationFacts.expectedVersion, parent.version)
  observed.scopeDirectory = delegationFacts.scopeDirectory
  observed.scopePeerScope = delegationFacts.scopePeerScope

  const delegationConfirm = record(
    await rpc.call("delegation", {
      operation: "confirm",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      expectedVersion: parent.version,
      targetSessionID: childSession.id,
      mode: "alert",
      challenge: delegationNonce,
      generation: delegationFacts.generation,
      termsDigest: string(delegationChallenge["termsDigest"], "delegation.termsDigest"),
      scopeDirectory: delegationFacts.scopeDirectory,
      scopePeerScope: delegationFacts.scopePeerScope,
    }),
    "delegation-confirm",
  )
  const confirmFacts = delegationCallFacts(delegationConfirm, "confirm")
  observed.delegationConfirm = confirmFacts
  checks.equal("delegation.confirm", confirmFacts.ok, true)
  if (!confirmFacts.ok) {
    throw new Error(`delegation.confirm refused: ${confirmFacts.failure?.code ?? "reason-unrecorded"}`)
  }
  checks.add("delegation.confirmNoChallenge", challengeOf(delegationConfirm) === null)
  const grant = isRecord(delegationConfirm["grant"]) ? delegationConfirm["grant"] : null
  checks.equal("delegation.grant", grant?.["state"], "granted")
  checks.equal("delegation.grant.target", grant?.["targetSessionID"], childSession.id)
  checks.equal("delegation.grant.mode", grant?.["mode"], "alert")
  checks.equal("delegation.grant.generation", grant?.["generation"], parent.generation)
  checks.equal("delegation.grant.scope", grant?.["scopeDirectory"], projectA)
  const grantID = string(grant?.["grantID"], "grant.grantID")
  checks.equal("delegation.nonceConsumed", challengeOf(delegationConfirm), null)

  // 4. Delegate the child task under the grant. This does not wake the child.
  const delegated = record(
    await rpc.call("delegate", {
      callerSessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      targetSessionID: childSession.id,
      requestID: "w3-child-delegate",
      goal: W3_GOAL,
      mode: "alert",
      expectedVersion: parent.version,
    }),
    "delegate",
  )
  const delegatedOutcome = record(delegated["outcome"], "delegate.outcome")
  checks.equal("delegate.created", delegatedOutcome["created"], true)
  const delegatedTaskRaw = record(delegatedOutcome["task"], "delegate.task")
  const childTask = safeTask(delegatedOutcome["task"])
  if (childTask === null) throw new Error("delegate returned no child task")
  checks.equal("delegate.state", childTask.watchState, "active")
  checks.equal("delegate.target", delegatedTaskRaw["targetSessionID"], childSession.id)
  checks.equal("delegate.initiator", delegatedTaskRaw["initiatorSessionID"], parent.sessionID)
  checks.equal("delegate.mode", delegatedTaskRaw["mode"], "alert")
  const child: ChildState = {
    sessionID: childSession.id,
    taskID: childTask.taskID,
    version: childTask.version,
    generation: childTask.generation,
    attemptsUsed: childTask.attemptsUsed,
  }
  observed.childSessionID = child.sessionID
  observed.childTaskID = child.taskID
  const parentViewCall = await delegationView(parent.sessionID, parent.taskID)
  const parentBeforeView = parentViewCall.view
  const parentBefore = await showTask(parent.sessionID, parent.taskID)
  const grantBefore = grantFacts(parentBeforeView)
  const childBeforeView = childFromView(parentBeforeView, child.taskID)
  observed.parentBefore = parentBefore
  observed.childBefore = childBeforeView
  observed.grantBefore = grantBefore
  checks.equal("child.delegated.parent", childBeforeView?.watchState, "active")

  // 5. Pause the child task itself through the actual control path.
  const paused = record(
    await rpc.call("pauseAndAwait", {
      callerSessionID: parent.sessionID,
      taskID: child.taskID,
      expectedVersion: child.version,
    }),
    "pause-child",
  )
  const pausedOutcome = record(paused["outcome"], "pause.outcome")
  checks.equal("child.pause.outcome", pausedOutcome["ok"], true)
  const stop = isRecord(paused["stop"]) ? paused["stop"] : null
  checks.equal("child.pause.quiesced", stop?.["quiesced"], true)
  checks.equal("child.pause.drained", stop?.["drained"], true)
  checks.equal("child.pause.timedOut", stop?.["timedOut"], false)
  checks.equal("child.pause.barrier", stop?.["barrier"], "stored")
  const pausedViewCall = await delegationView(parent.sessionID, parent.taskID)
  const pausedView = pausedViewCall.view
  const pausedChild = childFromView(pausedView, child.taskID)
  if (pausedChild === null) throw new Error("child pause returned no view")
  checks.equal("child.pause.state", pausedChild.watchState, "paused")
  const childVersionAfterPause = pausedChild.version

  // 6. Child-rebind review and same-owner resume.
  const childView = record(
    await rpc.call("childRecovery", {
      operation: "view",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
      mode: "alert",
      intent: "resume-monitoring",
    }),
    "child-view",
  )
  calls.push(factsOf(childView, "view"))
  const childViewPayload = record(childView["payload"], "child.view.payload")
  checks.equal("child.recovery.view", childViewPayload["ok"], true)
  if (childViewPayload["ok"] !== true) {
    throw new Error(`child recovery view refused: ${recoveryFailureCode(childViewPayload)}`)
  }
  checks.add("child.recovery.viewNoChallenge", childView["challenge"] === null)
  checks.equal("child.recovery.view.branch", record(childViewPayload["review"], "view.review")["branch"], "child-rebind")
  checks.equal("child.recovery.view.parent", record(childViewPayload["review"], "view.review")["parentTaskID"], parent.taskID)
  checks.equal("child.recovery.view.child", record(childViewPayload["review"], "view.review")["childTaskID"], child.taskID)

  const childPrepare = record(
    await rpc.call("childRecovery", {
      operation: "prepare",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion: childVersionAfterPause,
      expectedParentVersion: parent.version,
    }),
    "child-prepare",
  )
  calls.push(factsOf(childPrepare, "prepare"))
  const childPreparePayload = record(childPrepare["payload"], "child.prepare.payload")
  checks.equal("child.recovery.prepare", childPreparePayload["ok"], true)
  if (childPreparePayload["ok"] !== true) {
    throw new Error(`child recovery prepare refused: ${recoveryFailureCode(childPreparePayload)}`)
  }
  const childChallenge = string(childPrepare["challenge"], "child.challenge")
  const childTerms = string(childPrepare["termsDigest"], "child.termsDigest")
  nonces.add(childChallenge)
  const childReview = record(childPreparePayload["review"], "child.prepare.review")
  checks.equal("child.recovery.prepare.branch", childReview["branch"], "child-rebind")
  checks.equal("child.recovery.prepare.parent", childReview["parentTaskID"], parent.taskID)
  checks.equal("child.recovery.prepare.child", childReview["childTaskID"], child.taskID)
  checks.equal("child.recovery.prepare.expectedParent", number(childReview["expectedParentVersion"], "expectedParentVersion"), parent.version)
  const sourceGrants = Array.isArray(childReview["sourceGrants"]) ? childReview["sourceGrants"] : []
  const sourceGrant = isRecord(sourceGrants[0]) ? sourceGrants[0] : null
  checks.equal("child.recovery.prepare.source", sourceGrant?.["grantID"], grantID)

  const inspected = record(
    await rpc.call("inspectChild", {
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
    }),
    "inspect-child",
  )
  const inspection = captureChildInspection(inspected)
  inspections.push(inspection)
  checks.equal("child.inspect.available", inspection.available, true)
  checks.equal("child.inspect.pendingReview", inspection.pendingReview, true)
  checks.equal("child.inspect.owner", inspection.ownerMatches, true)
  checks.equal("child.inspect.source", inspection.sourceGrantID, grantID)
  checks.equal("child.inspect.intent", inspection.intent, "resume-monitoring")
  checks.equal("child.inspect.binding", binding(inspection.child), binding(pausedChild))
  checks.equal("child.inspect.sqlBinding", inspection.binding.watchState, "paused")
  checks.equal("child.inspect.sqlGeneration", inspection.binding.generation, child.generation)

  const childConfirm = record(
    await rpc.call("childRecovery", {
      operation: "confirm",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion: number(childReview["expectedTaskVersion"], "expectedTaskVersion"),
      expectedParentVersion: parent.version,
      challenge: childChallenge,
      termsDigest: childTerms,
    }),
    "child-confirm",
  )
  calls.push(factsOf(childConfirm, "confirm"))
  const childConfirmPayload = record(childConfirm["payload"], "child.confirm.payload")
  checks.equal("child.recovery.confirm", childConfirmPayload["ok"], true)
  if (childConfirmPayload["ok"] !== true) {
    throw new Error(`child recovery confirm refused: ${recoveryFailureCode(childConfirmPayload)}`)
  }
  checks.add("child.recovery.confirmNoChallenge", childConfirm["challenge"] === null)
  const confirmedChild = taskOf(childConfirm)
  if (confirmedChild === null) throw new Error("child confirm returned no task")
  const confirmedRaw = record(childConfirmPayload["task"], "child.confirm.task")
  checks.equal("child.recovery.target", confirmedRaw["targetSessionID"], child.sessionID)
  checks.equal("child.recovery.ownership", confirmedRaw["ownership"], "this-instance")
  checks.equal("child.recovery.generation", confirmedChild.generation, child.generation + 1)
  checks.equal("child.recovery.version", confirmedChild.version, childVersionAfterPause + 1)
  checks.equal("child.recovery.active", confirmedChild.watchState, "active")
  checks.equal("child.recovery.attempts", confirmedChild.attemptsUsed, 0)
  const oldFinalizer = isRecord(childConfirm["oldFinalizer"]) ? childConfirm["oldFinalizer"] : null
  checks.equal("child.oldFinalizer.rejected", oldFinalizer?.["quiesced"], false)
  checks.add(
    "child.oldFinalizer.reason",
    typeof oldFinalizer?.["reason"] === "string" && String(oldFinalizer["reason"]).length > 0,
  )
  for (const observation of [childConfirm["observerBefore"], childConfirm["observerAfter"]]) {
    checks.add(
      "child.observer.known",
      observation === null ||
        (isRecord(observation) && observation["state"] === "unknown"),
    )
  }

  const afterInspectionResponse = record(
    await rpc.call("inspectChild", {
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
    }),
    "inspect-child-after",
  )
  const afterInspection = captureChildInspection(afterInspectionResponse)
  inspections.push(afterInspection)
  checks.equal("child.inspect.afterAvailable", afterInspection.available, true)
  checks.equal("child.inspect.consumed", afterInspection.pendingReview, false)
  checks.equal("child.inspect.afterBinding", afterInspection.binding.watchState, "active")
  checks.equal(
    "child.inspect.afterGeneration",
    afterInspection.binding.generation,
    child.generation + 1,
  )

  // 7. Parent, source and sibling facts must not change.
  const parentAfter = await showTask(parent.sessionID, parent.taskID)
  const parentAfterViewCall = await delegationView(parent.sessionID, parent.taskID)
  const parentAfterView = parentAfterViewCall.view
  const grantAfter = grantFacts(parentAfterView)
  checks.add(
    "delegation.viewNoChallenge",
    [parentViewCall, pausedViewCall, parentAfterViewCall].every(
      (call) => call.response["challenge"] === null,
    ),
  )
  checks.equal("parent.unchanged", JSON.stringify(parentAfter), JSON.stringify(parentBefore))
  checks.equal("parent.active", parentAfter?.watchState, "active")
  checks.equal("source.unchanged", JSON.stringify(grantAfter), JSON.stringify(grantBefore))
  const childrenAfter = childrenFacts(parentAfterView)
  checks.equal("siblings.none", childrenAfter.length, 1)
  checks.equal("child.recovery.parentUnchanged", parentAfter?.generation, parent.generation)
  checks.equal("child.recovery.parentVersion", parentAfter?.version, parent.version)

  const childAfter = childFromView(parentAfterView, child.taskID)
  observed.parentAfter = parentAfter
  observed.childAfter = childAfter
  observed.grantAfter = grantAfter
  checks.equal("child.recovery.after", childAfter?.watchState, "active")

  const parentInbox = await api.inbox(parent.sessionID)
  const childInbox = await api.inbox(child.sessionID)
  checks.equal("queue.parentInbox", parentInbox.length, 0)
  checks.equal("queue.childInbox", childInbox.length, 0)
  observed.parentInbox = parentInbox.length
  observed.childInbox = childInbox.length
  const diagnostics = record(await rpc.call("diagnostics", {}), "diagnostics")
  checks.equal("queue.zero", diagnostics["deliverySends"], 0)
  const logText = readFileSync(probeLogPath, "utf8")
  checks.equal("log.noGoal", logText.includes(W3_GOAL), false)
  checks.add("log.probeNoNonce", !containsAnyNonce(logText, nonces))

  childCompleted = true
  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W3 server did not stop"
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
const cleanupEntries = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup")
checks.add("watch.cleanup", cleanupEntries.length > 0, cleanupEntries.length)
let serverLogText = ""
try {
  serverLogText = readFileSync(layout.serverLog, "utf8")
  checks.add("log.serverNoNonce", !containsAnyNonce(serverLogText, nonces))
} catch {
  checks.add("log.serverNoNonce", false, "server log unreadable")
}
const expectedChildCalls = 3
const childCallCount = calls.length === expectedChildCalls
checks.add("child.recovery.callCount", childCallCount, calls.length)
const perCallReads =
  childCallCount &&
  calls.every(
    (call) =>
      call.facts.reads.snapshots === 2 &&
      call.facts.reads.permissions === 2 &&
      call.facts.reads.asks === 2,
  )
checks.add("reads.perCall222", perCallReads)
const noInboxItems =
  childCallCount &&
  calls.every(
    (call) =>
      call.snapshots.length === 2 &&
      call.snapshots.every(
        (snapshot) =>
          snapshot.kind === "available" &&
          snapshot.inboxCount === 0 &&
          snapshot.sessionID === observed.childSessionID &&
          snapshot.requestedSessionID === observed.childSessionID,
      ),
  )
checks.add("queue.noInboxItems", noInboxItems)
const partialSnapshots =
  childCallCount &&
  calls.every(
    (call) =>
      call.snapshots.length === 2 &&
      call.snapshots.every((snapshot) => snapshot.kind === "available"),
  )
checks.add("child.recovery.snapshotAvailable", partialSnapshots)

const completedGroups = new Set<CoverageGroup>(["isolation"])
if (childCompleted) completedGroups.add("child")
const reportFor = (
  okValue: boolean,
  failureValue: string | null,
  failedNames: readonly string[],
  verifiedNames: readonly string[],
  retainedValue: boolean,
) => ({
  ok: okValue,
  failure: failureValue,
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
    retained: retainedValue,
  },
  checks: checks.entries,
  failed: failedNames,
  coverage: { planned: claims.map((claim) => claim.name), verified: verifiedNames, notCovered },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
    realHostChildCreate: true,
    matrix: { planned: ["child-rebind-alert-resume"], completed: childCompleted },
  },
  facts: {
    parent: {
      sessionID: observed.parentSessionID,
      taskID: observed.parentTaskID,
      before: observed.parentBefore,
      after: observed.parentAfter,
    },
    child: {
      sessionID: observed.childSessionID,
      taskID: observed.childTaskID,
      parentID: observed.parentSessionID,
      before: observed.childBefore,
      after: observed.childAfter,
    },
    delegation: {
      prepare: observed.delegationPrepare,
      confirm: observed.delegationConfirm,
      before: observed.grantBefore,
      after: observed.grantAfter,
      scopeDirectory: observed.scopeDirectory,
      scopePeerScope: observed.scopePeerScope,
    },
    calls,
    inspections,
    inboxes: { parent: observed.parentInbox, child: observed.childInbox },
  },
  scenarioError,
})
const draft = reportFor(false, null, [], [], true)
const reportLeaks = containsAnyNonce(JSON.stringify(draft), nonces)
checks.add("log.reportNoNonce", !reportLeaks)
const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const verified = verifiedCoverage(claims, completedGroups, checks.entries)
const failure =
  scenarioError ??
  (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`)
const report = reportFor(ok, failure, failed.map((entry) => entry.name), verified, retained)
let output = JSON.stringify(report, null, 2)
if (reportLeaks) output = redactNonces(output, nonces)
console.log(output)
if (!ok) process.exitCode = 1
if (!retained) rmSync(scratchRoot, { recursive: true, force: true })

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
