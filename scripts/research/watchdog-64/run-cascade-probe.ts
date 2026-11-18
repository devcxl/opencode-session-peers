/**
 * W4 isolated parent-cascade probe: actual host + actual modules.
 *
 * Root parent plus two real one-hop children, two controlled source grants,
 * actual delegation, an actual parent pause and child pauses, a parent-cascade
 * same-owner resume, then a fresh scoped grant to A, an actual child rebind,
 * and a B pause-duty/source-grant fence. No prompt, generation, interrupt,
 * steer or model request is used.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog-64/run-cascade-probe.ts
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
  captureWaitTask,
  containsAnyNonce,
  redactNonces,
  type SafeWaitTask,
} from "./wait-facts.ts"
import { W1_CANDIDATE_TUPLE } from "./watch-plugin/protocol.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const W4_GOAL = "W4 parent cascade probe"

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
    group: "cascade",
    prefixes: ["hello.", "enroll."],
    requires: ["hello.ok", "enroll.ok", "hello.appName", "hello.appVersion"],
  },
  {
    name: "real one-hop children and controlled source grants",
    group: "cascade",
    prefixes: ["childA.", "childB.", "delegation."],
    requires: [
      "childA.create.parent",
      "childB.create.parent",
      "delegation.a.grant",
      "delegation.b.grant",
      "delegate.a.state",
      "delegate.b.state",
    ],
  },
  {
    name: "parent and children paused with actual quiescence",
    group: "cascade",
    prefixes: ["pause."],
    requires: [
      "pause.parent.quiesced",
      "pause.childA.quiesced",
      "pause.childB.quiesced",
      "pause.parent.drained",
      "pause.childA.drained",
      "pause.childB.drained",
    ],
  },
  {
    name: "parent cascade resumes the parent and retires sources",
    group: "cascade",
    prefixes: ["cascade."],
    requires: [
      "cascade.prepare",
      "cascade.confirm",
      "cascade.parent",
      "cascade.children",
      "cascade.sourcesRevoked",
      "cascade.audit.intent",
      "cascade.audit.ordinal",
      "cascade.oldFinalizer",
    ],
  },
  {
    name: "scoped re-grant and child rebind leave B and the parent unchanged",
    group: "cascade",
    prefixes: ["regrant.", "rebindA.", "siblingB.", "parent."],
    requires: [
      "regrant.a.grant",
      "rebindA.confirm",
      "rebindA.generation",
      "siblingB.unchanged",
      "parent.unchanged",
    ],
  },
  {
    name: "new child pause duty fences the B source grant",
    group: "cascade",
    prefixes: ["retryB."],
    requires: ["retryB.report", "retryB.fence", "retryB.noChallenge"],
  },
  {
    name: "live service registry untouched",
    group: "isolation",
    prefixes: ["isolation."],
    requires: ["isolation.liveServiceUntouched", "isolation.allServersStopped"],
  },
]
const notCovered = [
  "real held stop race: the B duty/grant fence is demonstrated sequentially, backend race TDD owns the held case",
  "limited-correction derived-grant revocation: alert children have no derived grant; the backend fixture covers limited",
  "cross-owner transfer, grandchildren recursion or broader sibling matrices, running-session stop and permission/form pending",
  "production entry, whitelist/tuple support and full #64 recovery",
]

const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-cascade-"))
const layout = candidateLayout(scratchRoot, "cascade", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [WATCH_PLUGIN_DIR] })
const probeLogPath = join(layout.root, "cascade-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

interface TaskState {
  sessionID: string
  taskID: string
  version: number
  generation: number
  attemptsUsed: number
}

interface CallReport {
  readonly phase: string
  readonly targetSessionID: string
  readonly facts: RecoveryFacts
  readonly snapshots: readonly SafeSnapshotSummary[]
}

let instance: InstanceHandle | undefined
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let projectA = ""
let runtimeFacts: SafeRuntimeFacts | null = null
let activationID = ""
let scenarioError: string | null = null
let cascadeCompleted = false
const nonces = new Set<string>()
const calls: CallReport[] = []
const delegationCalls: Record<string, unknown>[] = []
const observed: {
  parentBefore: SafeWaitTask | null
  parentAfter: SafeWaitTask | null
  childABefore: SafeWaitTask | null
  childAAfter: Record<string, unknown> | null
  childBBefore: SafeWaitTask | null
  childBAfter: Record<string, unknown> | null
  grantABefore: Record<string, unknown> | null
  regrantA: Record<string, unknown> | null
  grantAAfterRebind: Record<string, unknown> | null
  grantBBefore: Record<string, unknown> | null
  audit: Record<string, unknown> | null
  auditChildren: readonly Record<string, unknown>[]
  grantsAfter: readonly Record<string, unknown>[]
  retryBStop: Record<string, unknown> | null
  retryBGrant: Record<string, unknown> | null
} = {
  parentBefore: null,
  parentAfter: null,
  childABefore: null,
  childAAfter: null,
  childBBefore: null,
  childBAfter: null,
  grantABefore: null,
  regrantA: null,
  grantAAfterRebind: null,
  grantBBefore: null,
  audit: null,
  auditChildren: [],
  grantsAfter: [],
  retryBStop: null,
  retryBGrant: null,
}
const sessions: Record<string, string> = {}

const record = (value: unknown, label = "value"): Record<string, unknown> => {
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
const childOf = (value: unknown): SafeWaitTask | null => captureWaitTask(value)

function factsOf(value: unknown, phase: string, targetSessionID: string): CallReport {
  return {
    phase,
    targetSessionID,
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
): Record<string, unknown> {
  const failure = isRecord(response["failure"]) ? response["failure"] : null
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

async function showTask(sessionID: string, taskID: string): Promise<SafeWaitTask | null> {
  if (rpc === undefined) return null
  const response = record(await rpc.call("show", { sessionID, taskID }), "show")
  return childOf(record(response["outcome"], "show.outcome")["task"])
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

function childrenFacts(view: Record<string, unknown>): readonly Record<string, unknown>[] {
  return Array.isArray(view["children"]) ? view["children"].filter(isRecord) : []
}

function grantForTarget(
  view: Record<string, unknown>,
  targetSessionID: string,
  state?: "granted" | "revoked",
): Record<string, unknown> | null {
  const grants = Array.isArray(view["grants"]) ? view["grants"] : []
  const match = grants.find(
    (entry) =>
      isRecord(entry) &&
      entry["targetSessionID"] === targetSessionID &&
      (state === undefined || entry["state"] === state),
  )
  return isRecord(match) ? match : null
}

async function enrollParent(): Promise<TaskState> {
  if (api === undefined || rpc === undefined) throw new Error("the W4 harness is not started")
  const session = await api.createSession({ directory: projectA, title: "W4 parent" })
  sessions["parent"] = session.id
  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: session.id,
      targetSessionID: session.id,
      requestID: "w4-parent-enroll",
      goal: W4_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const outcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal("enroll.ok", outcome["ok"], true)
  const task = childOf(outcome["task"])
  if (task === null) throw new Error("parent enroll returned no task")
  checks.equal("enroll.state", task.watchState, "active")
  return {
    sessionID: session.id,
    taskID: task.taskID,
    version: task.version,
    generation: task.generation,
    attemptsUsed: task.attemptsUsed,
  }
}

async function createChild(parent: TaskState, label: "A" | "B"): Promise<TaskState> {
  if (api === undefined) throw new Error("the W4 harness is not started")
  const session = await api.createSession({
    directory: projectA,
    parentID: parent.sessionID,
    title: `W4 child ${label}`,
  })
  sessions[`child${label}`] = session.id
  checks.equal(`child${label}.create.parent`, session.parentID, parent.sessionID)
  checks.equal(`child${label}.create.location`, session.directory, projectA)
  const readback = await api.getSession(session.id)
  checks.equal(`child${label}.create.readback`, readback.parentID, parent.sessionID)
  return {
    sessionID: session.id,
    taskID: "",
    version: 0,
    generation: 0,
    attemptsUsed: 0,
  }
}

async function delegationGrant(
  parent: TaskState,
  child: TaskState,
  label: string,
): Promise<{ readonly grant: Record<string, unknown>; readonly nonce: string }> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const prepare = record(
    await rpc.call("delegation", {
      operation: "prepare",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      expectedVersion: parent.version,
      targetSessionID: child.sessionID,
      mode: "alert",
    }),
    `delegation-${label}-prepare`,
  )
  const prepareFacts = delegationCallFacts(prepare, "prepare")
  delegationCalls.push({ targetSessionID: child.sessionID, label, ...prepareFacts })
  checks.equal(`delegation.${label}.prepare`, prepareFacts["ok"], true)
  if (prepareFacts["ok"] !== true) {
    throw new Error(`delegation.${label}.prepare refused: ${(prepareFacts["failure"] as Record<string, unknown> | null)?.["code"] ?? "reason-unrecorded"}`)
  }
  const challenge = challengeOf(prepare)
  if (challenge === null) throw new Error(`delegation.${label} prepare returned no challenge`)
  const nonce = string(challenge["challenge"], `delegation.${label}.challenge`)
  nonces.add(nonce)
  const confirm = record(
    await rpc.call("delegation", {
      operation: "confirm",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      expectedVersion: parent.version,
      targetSessionID: child.sessionID,
      mode: "alert",
      challenge: nonce,
      generation: challenge["generation"],
      termsDigest: challenge["termsDigest"],
      scopeDirectory: challenge["scopeDirectory"],
      scopePeerScope: challenge["scopePeerScope"],
    }),
    `delegation-${label}-confirm`,
  )
  const confirmFacts = delegationCallFacts(confirm, "confirm")
  delegationCalls.push({ targetSessionID: child.sessionID, label, ...confirmFacts })
  checks.equal(`delegation.${label}.confirm`, confirmFacts["ok"], true)
  if (confirmFacts["ok"] !== true) {
    throw new Error(`delegation.${label}.confirm refused: ${(confirmFacts["failure"] as Record<string, unknown> | null)?.["code"] ?? "reason-unrecorded"}`)
  }
  checks.add(`delegation.${label}.confirmNoChallenge`, challengeOf(confirm) === null)
  const grant = isRecord(confirm["grant"]) ? confirm["grant"] : null
  if (grant === null) throw new Error(`delegation.${label} returned no grant`)
  checks.equal(`delegation.${label}.grant`, grant["state"], "granted")
  checks.equal(`delegation.${label}.grantTarget`, grant["targetSessionID"], child.sessionID)
  checks.equal(`delegation.${label}.grantMode`, grant["mode"], "alert")
  return { grant, nonce }
}

async function delegate(
  parent: TaskState,
  child: TaskState,
  label: string,
): Promise<TaskState> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const response = record(
    await rpc.call("delegate", {
      callerSessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      targetSessionID: child.sessionID,
      requestID: `w4-child-${label}`,
      goal: W4_GOAL,
      mode: "alert",
      expectedVersion: parent.version,
    }),
    "delegate",
  )
  const outcome = record(response["outcome"], "delegate.outcome")
  checks.equal(`delegate.${label}.created`, outcome["created"], true)
  const task = childOf(outcome["task"])
  if (task === null) throw new Error(`delegate ${label} returned no child task`)
  checks.equal(`delegate.${label}.state`, task.watchState, "active")
  checks.equal(`delegate.${label}.target`, record(outcome["task"])["targetSessionID"], child.sessionID)
  return {
    sessionID: child.sessionID,
    taskID: task.taskID,
    version: task.version,
    generation: task.generation,
    attemptsUsed: task.attemptsUsed,
  }
}

async function pause(
  callerSessionID: string,
  task: TaskState,
  label: string,
): Promise<{ readonly stop: Record<string, unknown>; readonly task: SafeWaitTask | null }> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const response = record(
    await rpc.call("pauseAndAwait", {
      callerSessionID,
      taskID: task.taskID,
      expectedVersion: task.version,
    }),
    "pause",
  )
  const outcome = record(response["outcome"], "pause.outcome")
  checks.equal(`pause.${label}.outcome`, outcome["ok"], true)
  const stop = isRecord(response["stop"]) ? response["stop"] : null
  checks.equal(`pause.${label}.quiesced`, stop?.["quiesced"], true)
  checks.equal(`pause.${label}.drained`, stop?.["drained"], true)
  checks.equal(`pause.${label}.timedOut`, stop?.["timedOut"], false)
  checks.equal(`pause.${label}.barrier`, stop?.["barrier"], "stored")
  const paused = childOf(outcome["task"])
  if (label === "parent") checks.equal("pause.parent.state", paused?.watchState, "paused")
  return { stop: stop ?? {}, task: paused }
}

async function childTaskFromView(
  parent: TaskState,
  childSessionID: string,
  label: string,
): Promise<SafeWaitTask> {
  const call = await delegationView(parent.sessionID, parent.taskID)
  const entry = childrenFacts(call.view).find((row) => row["targetSessionID"] === childSessionID)
  const task = entry !== undefined && isRecord(entry["task"]) ? captureWaitTask(entry["task"]) : null
  if (task === null) throw new Error(`delegation view has no ${label} child task`)
  return task
}

async function cascadeCall(
  operation: "view" | "prepare" | "confirm",
  parent: TaskState,
  expectedVersion: number,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly response: Record<string, unknown>; readonly report: CallReport; readonly challenge: string | null; readonly termsDigest: string | null }> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const response = record(
    await rpc.call("cascadeRecovery", {
      operation,
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion,
      ...(typeof extra["challenge"] === "string" ? { challenge: extra["challenge"] } : {}),
      ...(typeof extra["termsDigest"] === "string" ? { termsDigest: extra["termsDigest"] } : {}),
    }),
    `cascade-${operation}`,
  )
  return {
    response,
    report: factsOf(response, `cascade.${operation}`, parent.sessionID),
    challenge: typeof response["challenge"] === "string" ? response["challenge"] : null,
    termsDigest: typeof response["termsDigest"] === "string" ? response["termsDigest"] : null,
  }
}

async function childCall(
  operation: "prepare" | "confirm",
  parent: TaskState,
  child: TaskState,
  childVersion: number,
  parentVersion: number,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly response: Record<string, unknown>; readonly report: CallReport; readonly challenge: string | null; readonly termsDigest: string | null }> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const response = record(
    await rpc.call("childRecovery", {
      operation,
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      childTaskID: child.taskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion: childVersion,
      expectedParentVersion: parentVersion,
      ...(typeof extra["challenge"] === "string" ? { challenge: extra["challenge"] } : {}),
      ...(typeof extra["termsDigest"] === "string" ? { termsDigest: extra["termsDigest"] } : {}),
    }),
    `child-${operation}`,
  )
  return {
    response,
    report: factsOf(response, `childA.${operation}`, child.sessionID),
    challenge: typeof response["challenge"] === "string" ? response["challenge"] : null,
    termsDigest: typeof response["termsDigest"] === "string" ? response["termsDigest"] : null,
  }
}

async function inspectCascade(
  parent: TaskState,
): Promise<{ readonly response: Record<string, unknown>; readonly audit: Record<string, unknown> | null; readonly children: readonly Record<string, unknown>[]; readonly grants: readonly Record<string, unknown>[] }> {
  if (rpc === undefined) throw new Error("the W4 harness is not started")
  const response = record(
    await rpc.call("inspectCascade", { sessionID: parent.sessionID, parentTaskID: parent.taskID }),
    "inspect-cascade",
  )
  return {
    response,
    audit: isRecord(response["audit"]) ? response["audit"] : null,
    children: Array.isArray(response["children"]) ? response["children"].filter(isRecord) : [],
    grants: Array.isArray(response["grants"]) ? response["grants"].filter(isRecord) : [],
  }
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
  if (hello === undefined) throw new Error("the W4 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  activationID = string(hello["activationID"], "hello.activationID")
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)
  checks.equal("hello.candidateTuple", W1_CANDIDATE_TUPLE, `cli/${WATCH64_ARTIFACT.version}/linux/x64`)

  const parent = await enrollParent()
  const childA = await createChild(parent, "A")
  const childB = await createChild(parent, "B")

  const grantA = await delegationGrant(parent, childA, "a")
  const grantB = await delegationGrant(parent, childB, "b")
  const childATask = await delegate(parent, childA, "a")
  const childBTask = await delegate(parent, childB, "b")
  childA.taskID = childATask.taskID
  childA.version = childATask.version
  childA.generation = childATask.generation
  childB.taskID = childBTask.taskID
  childB.version = childBTask.version
  childB.generation = childBTask.generation

  // Pause children while the parent is still active, so the actual delegation
  // view remains authorized; then pause the parent. show redacts a delegated child.
  await pause(parent.sessionID, childA, "childA")
  await pause(parent.sessionID, childB, "childB")
  const pausedA = await childTaskFromView(parent, childA.sessionID, "A")
  const pausedB = await childTaskFromView(parent, childB.sessionID, "B")
  await pause(parent.sessionID, parent, "parent")
  const pausedParent = await showTask(parent.sessionID, parent.taskID)
  if (pausedParent === null) throw new Error("parent pause returned no task")
  checks.equal("pause.parent.state", pausedParent.watchState, "paused")
  checks.equal("pause.childA.state", pausedA.watchState, "paused")
  checks.equal("pause.childB.state", pausedB.watchState, "paused")

  const parentPausedVersion = pausedParent.version
  const aPausedVersion = pausedA.version
  const bPausedVersion = pausedB.version
  const childrenBefore = await delegationView(parent.sessionID, parent.taskID)
  observed.parentBefore = pausedParent
  observed.childABefore = pausedA
  observed.childBBefore = pausedB
  observed.grantABefore = grantForTarget(childrenBefore.view, childA.sessionID, "granted")
  observed.grantBBefore = grantForTarget(childrenBefore.view, childB.sessionID, "granted")

  // Parent-cascade view/prepare/confirm. The nonce stays in harness memory.
  const cascadeView = await cascadeCall("view", parent, parentPausedVersion)
  calls.push(cascadeView.report)
  const cascadeViewPayload = record(cascadeView.response["payload"], "cascade.view.payload")
  checks.equal("cascade.view", cascadeViewPayload["ok"], true)
  if (cascadeViewPayload["ok"] !== true) {
    throw new Error(`cascade view refused: ${recoveryFailureCode(cascadeViewPayload)}`)
  }
  const cascadeReview = record(cascadeViewPayload["review"], "cascade.view.review")
  checks.equal("cascade.view.branch", cascadeReview["branch"], "parent-cascade")
  checks.equal("cascade.view.parent", cascadeReview["parentTaskID"], parent.taskID)
  const cascadeChildren = Array.isArray(cascadeReview["children"]) ? cascadeReview["children"] : []
  checks.equal("cascade.view.children", cascadeChildren.length, 2)
  checks.add("cascade.view.viewNoChallenge", cascadeView.response["challenge"] === null)

  const cascadePrepare = await cascadeCall("prepare", parent, parentPausedVersion)
  calls.push(cascadePrepare.report)
  const cascadePreparePayload = record(cascadePrepare.response["payload"], "cascade.prepare.payload")
  checks.equal("cascade.prepare", cascadePreparePayload["ok"], true)
  if (cascadePreparePayload["ok"] !== true) {
    throw new Error(`cascade prepare refused: ${recoveryFailureCode(cascadePreparePayload)}`)
  }
  const cascadeChallenge = string(cascadePrepare.challenge, "cascade.challenge")
  const cascadeTerms = string(cascadePrepare.termsDigest, "cascade.termsDigest")
  nonces.add(cascadeChallenge)
  const cascadePrepareReview = record(cascadePreparePayload["review"], "cascade.prepare.review")
  checks.equal("cascade.prepare.branch", cascadePrepareReview["branch"], "parent-cascade")
  const cascadeSources = Array.isArray(cascadePrepareReview["sourceGrants"])
    ? cascadePrepareReview["sourceGrants"]
    : []
  checks.equal("cascade.prepare.sources", cascadeSources.length, 2)

  const cascadeConfirm = await cascadeCall("confirm", parent, parentPausedVersion, {
    challenge: cascadeChallenge,
    termsDigest: cascadeTerms,
  })
  calls.push(cascadeConfirm.report)
  const cascadeConfirmPayload = record(cascadeConfirm.response["payload"], "cascade.confirm.payload")
  checks.equal("cascade.confirm", cascadeConfirmPayload["ok"], true)
  if (cascadeConfirmPayload["ok"] !== true) {
    throw new Error(`cascade confirm refused: ${recoveryFailureCode(cascadeConfirmPayload)}`)
  }
  checks.add("cascade.confirm.noChallenge", cascadeConfirm.response["challenge"] === null)
  const confirmedParent = childOf(cascadeConfirmPayload["task"])
  checks.equal("cascade.parent", confirmedParent?.generation, parent.generation + 1)
  checks.equal("cascade.parentVersion", confirmedParent?.version, parentPausedVersion + 1)
  checks.equal("cascade.parentActive", confirmedParent?.watchState, "active")
  const audit = await inspectCascade(parent)
  observed.audit = audit.audit
  observed.auditChildren = audit.children
  observed.grantsAfter = audit.grants
  const confirmedA = audit.children.find((entry) => entry["taskID"] === pausedA.taskID) ?? null
  const confirmedB = audit.children.find((entry) => entry["taskID"] === pausedB.taskID) ?? null
  checks.equal("cascade.childA", confirmedA?.["watchState"], "paused")
  checks.equal("cascade.childB", confirmedB?.["watchState"], "paused")
  checks.equal("cascade.childAVersion", confirmedA?.["version"], aPausedVersion + 1)
  checks.equal("cascade.childBVersion", confirmedB?.["version"], bPausedVersion + 1)
  checks.equal("cascade.childAGeneration", confirmedA?.["generation"], pausedA.generation)
  checks.equal("cascade.childBGeneration", confirmedB?.["generation"], pausedB.generation)
  checks.equal("cascade.childAAttempts", confirmedA?.["attemptsUsed"], 0)
  checks.equal("cascade.childBAttempts", confirmedB?.["attemptsUsed"], 0)

  const oldFinalizer = isRecord(cascadeConfirm.response["oldFinalizer"])
    ? cascadeConfirm.response["oldFinalizer"]
    : null
  checks.equal("cascade.oldFinalizer", oldFinalizer?.["quiesced"], false)
  checks.add("cascade.oldFinalizerReason", typeof oldFinalizer?.["reason"] === "string" && oldFinalizer["reason"].length > 0)
  for (const observation of [cascadeConfirm.response["observerBefore"], cascadeConfirm.response["observerAfter"]]) {
    checks.add(
      "cascade.observerUnknown",
      observation === null || (isRecord(observation) && observation["state"] === "unknown"),
    )
  }

  checks.add("cascade.inspectAvailable", audit.response["available"] === true)
  checks.add("cascade.audit", audit.audit !== null)
  checks.equal("cascade.audit.oldOwner", audit.audit?.["oldOwnerActivation"], activationID)
  checks.equal("cascade.audit.newOwner", audit.audit?.["newOwnerActivation"], activationID)
  checks.equal("cascade.audit.oldGen", audit.audit?.["oldGeneration"], parent.generation)
  checks.equal("cascade.audit.oldParentVersion", audit.audit?.["oldParentVersion"], parentPausedVersion)
  checks.equal("cascade.audit.intent", audit.audit?.["intent"], "resume-monitoring")
  checks.equal("cascade.audit.parentGen", audit.audit?.["newGeneration"], parent.generation + 1)
  checks.equal("cascade.audit.parentVersion", audit.audit?.["newParentVersion"], parentPausedVersion + 1)
  const confirmOrdinal = cascadeConfirm.report.facts.evidence?.inboxOrdinal ?? null
  checks.equal("cascade.audit.ordinal", audit.audit?.["hostInboxOrdinal"], confirmOrdinal)
  checks.add("cascade.audit.ordinalPresent", confirmOrdinal !== null)
  const auditChildren = audit.children
  checks.equal("cascade.audit.children", auditChildren.length, 2)
  const auditA = auditChildren.find((entry) => entry["taskID"] === pausedA.taskID)
  const auditB = auditChildren.find((entry) => entry["taskID"] === pausedB.taskID)
  checks.equal("cascade.audit.childAOldVersion", auditA?.["oldVersion"], aPausedVersion)
  checks.equal("cascade.audit.childANewVersion", auditA?.["newVersion"], aPausedVersion + 1)
  checks.equal("cascade.audit.childAOwner", auditA?.["oldOwnerActivation"], auditA?.["ownerActivation"])
  checks.equal("cascade.audit.childAGen", auditA?.["oldGeneration"], auditA?.["newGeneration"])
  checks.equal("cascade.audit.childBOldVersion", auditB?.["oldVersion"], bPausedVersion)
  checks.equal("cascade.audit.childBNewVersion", auditB?.["newVersion"], bPausedVersion + 1)
  checks.equal("cascade.audit.childBOwner", auditB?.["oldOwnerActivation"], auditB?.["ownerActivation"])
  checks.equal("cascade.audit.childBGen", auditB?.["oldGeneration"], auditB?.["newGeneration"])
  const childSet =
    auditChildren.length === 2 &&
    auditChildren.some((entry) => entry["taskID"] === pausedA.taskID) &&
    auditChildren.some((entry) => entry["taskID"] === pausedB.taskID) &&
    auditChildren.every(
      (entry) =>
        entry["watchState"] === "paused" &&
        entry["attemptsUsed"] === 0 &&
        entry["oldOwnerActivation"] === entry["ownerActivation"] &&
        entry["oldGeneration"] === entry["newGeneration"] &&
        entry["newVersion"] === number(entry["oldVersion"], "child.oldVersion") + 1,
    )
  checks.add("cascade.children", childSet)
  checks.add("cascade.sourceABefore", observed.grantABefore !== null)
  checks.add("cascade.sourceBBefore", observed.grantBBefore !== null)
  const oldGrantA = audit.grants.find((grant) => grant["grantID"] === grantA.grant["grantID"]) ?? null
  const oldGrantB = audit.grants.find((grant) => grant["grantID"] === grantB.grant["grantID"]) ?? null
  checks.add("cascade.sourceAExact", oldGrantA !== null)
  checks.add("cascade.sourceBExact", oldGrantB !== null)
  checks.equal("cascade.sourceAState", oldGrantA?.["state"], "revoked")
  checks.equal("cascade.sourceBState", oldGrantB?.["state"], "revoked")
  checks.equal("cascade.sourceAVersion", oldGrantA?.["version"], number(grantA.grant["version"], "grantA.version") + 1)
  checks.equal("cascade.sourceBVersion", oldGrantB?.["version"], number(grantB.grant["version"], "grantB.version") + 1)
  checks.equal("cascade.sourceATarget", oldGrantA?.["targetSessionID"], childA.sessionID)
  checks.equal("cascade.sourceBTarget", oldGrantB?.["targetSessionID"], childB.sessionID)
  const revoked = audit.grants.filter((grant) => grant["state"] === "revoked")
  checks.equal("cascade.sourcesRevoked", revoked.length, 2)
  checks.equal("cascade.newGrantBeforeRegrant", audit.grants.filter((grant) => grant["state"] === "granted").length, 0)

  // Fresh scoped source grant to A only; this is a new parent binding, not inheritance.
  const regrantA = await delegationGrant(
    { ...parent, version: number(confirmedParent?.version, "parent.version"), generation: number(confirmedParent?.generation, "parent.generation") },
    childA,
    "a2",
  )
  observed.regrantA = regrantA.grant
  checks.equal("regrant.a.grant", regrantA.grant["state"], "granted")
  checks.equal("regrant.a.target", regrantA.grant["targetSessionID"], childA.sessionID)
  checks.equal("regrant.a.mode", regrantA.grant["mode"], "alert")
  checks.equal("regrant.a.generation", regrantA.grant["generation"], confirmedParent?.generation)
  checks.equal("regrant.a.scope", regrantA.grant["scopeDirectory"], projectA)

  const childPrepare = await childCall(
    "prepare",
    { ...parent, version: number(confirmedParent?.version, "parent.version") },
    childA,
    number(confirmedA?.["version"], "childA.version"),
    number(confirmedParent?.version, "parent.version"),
  )
  calls.push(childPrepare.report)
  const childPreparePayload = record(childPrepare.response["payload"], "childA.prepare.payload")
  checks.equal("rebindA.prepare", childPreparePayload["ok"], true)
  if (childPreparePayload["ok"] !== true) {
    throw new Error(`child A rebind prepare refused: ${recoveryFailureCode(childPreparePayload)}`)
  }
  const childChallenge = string(childPrepare.challenge, "child.challenge")
  const childTerms = string(childPrepare.termsDigest, "child.termsDigest")
  nonces.add(childChallenge)
  const childReview = record(childPreparePayload["review"], "childA.prepare.review")
  checks.equal("rebindA.branch", childReview["branch"], "child-rebind")
  checks.equal("rebindA.source", (Array.isArray(childReview["sourceGrants"]) ? childReview["sourceGrants"] : []).length, 1)
  const rebindSource = (Array.isArray(childReview["sourceGrants"]) ? childReview["sourceGrants"] : [])
    .map((entry) => record(entry, "rebind.source"))[0]
  checks.equal("rebindA.sourceGrantID", rebindSource?.["grantID"], regrantA.grant["grantID"])
  checks.equal("rebindA.sourceGrantVersion", rebindSource?.["version"], regrantA.grant["version"])
  const childConfirm = await childCall(
    "confirm",
    { ...parent, version: number(confirmedParent?.version, "parent.version") },
    childA,
    number(childReview["expectedTaskVersion"], "child.expectedTaskVersion"),
    number(confirmedParent?.version, "parent.version"),
    { challenge: childChallenge, termsDigest: childTerms },
  )
  calls.push(childConfirm.report)
  const childConfirmPayload = record(childConfirm.response["payload"], "childA.confirm.payload")
  checks.equal("rebindA.confirm", childConfirmPayload["ok"], true)
  if (childConfirmPayload["ok"] !== true) {
    throw new Error(`child A rebind confirm refused: ${recoveryFailureCode(childConfirmPayload)}`)
  }
  checks.add("rebindA.noChallenge", childConfirm.response["challenge"] === null)
  const rebindATask = childOf(childConfirmPayload["task"])
  checks.equal("rebindA.generation", rebindATask?.generation, number(confirmedA?.["generation"], "childA.generation") + 1)
  checks.equal("rebindA.version", rebindATask?.version, number(confirmedA?.["version"], "childA.version") + 1)
  checks.equal("rebindA.active", rebindATask?.watchState, "active")
  checks.equal("rebindA.attempts", rebindATask?.attemptsUsed, 0)

  // B must stay paused with its own generation/version/budget intact.
  const afterRebindInspection = await inspectCascade(parent)
  const afterA = afterRebindInspection.children.find((entry) => entry["taskID"] === pausedA.taskID) ?? null
  const afterB = afterRebindInspection.children.find((entry) => entry["taskID"] === pausedB.taskID) ?? null
  observed.childAAfter = afterA
  observed.childBAfter = afterB
  observed.parentAfter = await showTask(parent.sessionID, parent.taskID)
  const afterRebindView = await delegationView(parent.sessionID, parent.taskID)
  checks.add(
    "delegation.viewNoChallenge",
    childrenBefore.response["challenge"] === null && afterRebindView.response["challenge"] === null,
  )
  const afterGrantA = grantForTarget(afterRebindView.view, childA.sessionID, "granted")
  observed.grantAAfterRebind = afterGrantA
  checks.equal("sourceA.unchangedAfterRebind", JSON.stringify(afterGrantA), JSON.stringify(regrantA.grant))
  checks.equal("siblingB.unchanged", JSON.stringify(afterB), JSON.stringify(confirmedB))
  checks.equal("parent.unchanged", JSON.stringify(observed.parentAfter), JSON.stringify(confirmedParent))
  checks.equal("rebindA.parent", observed.parentAfter?.generation, parent.generation + 1)

  // Retry a pause duty on the already-paused B, then the parent's new source
  // grant to B must be refused by the new child duty fence before a challenge.
  const retryB = await pause(parent.sessionID, { ...childB, version: bPausedVersion + 1 }, "childBRetry")
  observed.retryBStop = retryB.stop
  checks.add(
    "retryB.report",
    retryB.stop["barrier"] === "stored" &&
      retryB.stop["drained"] === true &&
      retryB.stop["timedOut"] === false &&
      retryB.stop["quiesced"] === true,
  )
  const retryGrant = record(
    await rpc.call("delegation", {
      operation: "prepare",
      sessionID: parent.sessionID,
      parentTaskID: parent.taskID,
      expectedVersion: number(observed.parentAfter?.version, "parent.version"),
      targetSessionID: childB.sessionID,
      mode: "alert",
    }),
    "delegation-b-retry-prepare",
  )
  const retryFacts = delegationCallFacts(retryGrant, "prepare")
  observed.retryBGrant = retryFacts
  delegationCalls.push({ targetSessionID: childB.sessionID, label: "b-retry", ...retryFacts })
  checks.equal("retryB.fence", retryFacts["ok"], false)
  checks.add("retryB.noChallenge", retryGrant["challenge"] === null)
  const retryFailure = isRecord(retryGrant["failure"]) ? retryGrant["failure"] : null
  checks.add("retryB.failureCode", typeof retryFailure?.["code"] === "string" && retryFailure["code"].length > 0)

  const finalInspection = await inspectCascade(parent)
  const finalB = finalInspection.children.find((entry) => entry["taskID"] === pausedB.taskID) ?? null
  checks.equal("retryB.paused", finalB?.["watchState"], "paused")
  checks.equal("retryB.version", finalB?.["version"], bPausedVersion + 1)
  const finalParent = await showTask(parent.sessionID, parent.taskID)
  checks.equal("retryB.parentUnchanged", JSON.stringify(finalParent), JSON.stringify(observed.parentAfter))
  const grantedB = finalInspection.grants.filter(
    (grant) => grant["targetSessionID"] === childB.sessionID && grant["state"] === "granted",
  )
  checks.equal("retryB.noNewGrant", grantedB.length, 0)

  const parentInbox = await api.inbox(parent.sessionID)
  const childAInbox = await api.inbox(childA.sessionID)
  const childBInbox = await api.inbox(childB.sessionID)
  checks.equal("queue.parentInbox", parentInbox.length, 0)
  checks.equal("queue.childAInbox", childAInbox.length, 0)
  checks.equal("queue.childBInbox", childBInbox.length, 0)
  const diagnostics = record(await rpc.call("diagnostics", {}), "diagnostics")
  checks.equal("queue.zero", diagnostics["deliverySends"], 0)
  const logText = readFileSync(probeLogPath, "utf8")
  checks.equal("log.noGoal", logText.includes(W4_GOAL), false)
  checks.add("log.probeNoNonce", !containsAnyNonce(logText, nonces))

  cascadeCompleted = true
  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W4 server did not stop"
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
const cascadeCalls = calls.filter((call) => call.phase.startsWith("cascade."))
const childCalls = calls.filter((call) => call.phase.startsWith("childA."))
checks.equal("cascade.callCount", cascadeCalls.length, 3)
checks.equal("rebindA.callCount", childCalls.length, 2)
const callSets = [
  { label: "cascade", calls: cascadeCalls, target: sessions["parent"] },
  { label: "rebindA", calls: childCalls, target: sessions["childA"] },
]
checks.add(
  "reads.perCall222",
  callSets.every((set) =>
    set.calls.length > 0 &&
    set.calls.every(
      (call) =>
        call.facts.reads.snapshots === 2 &&
        call.facts.reads.permissions === 2 &&
        call.facts.reads.asks === 2,
    ),
  ),
)
checks.add(
  "queue.noInboxItems",
  callSets.every((set) =>
    set.calls.length > 0 &&
    set.calls.every(
      (call) =>
        call.targetSessionID === set.target &&
        call.snapshots.length === 2 &&
        call.snapshots.every(
          (snapshot) =>
            snapshot.kind === "available" &&
            snapshot.inboxCount === 0 &&
            snapshot.sessionID === set.target &&
            snapshot.requestedSessionID === set.target,
        ),
    ),
  ),
)
const completedGroups = new Set<CoverageGroup>(["isolation"])
if (cascadeCompleted) completedGroups.add("cascade")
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
  sessions,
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
    realHostCascade: true,
    matrix: { planned: ["parent-cascade", "child-rebind-A", "retry-B-duty-fence"], completed: cascadeCompleted },
  },
  facts: {
    parent: observed.parentBefore,
    parentAfter: observed.parentAfter,
    childA: { before: observed.childABefore, after: observed.childAAfter },
    childB: { before: observed.childBBefore, after: observed.childBAfter },
    grants: {
      aBefore: observed.grantABefore,
      aRegrant: observed.regrantA,
      aAfterRegrant: observed.grantAAfterRebind,
      bBefore: observed.grantBBefore,
    },
    audit: observed.audit,
    auditChildren: observed.auditChildren,
    grantsAfter: observed.grantsAfter,
    retryB: { stop: observed.retryBStop, grant: observed.retryBGrant },
    delegationCalls,
    calls,
  },
  scenarioError,
})
const draft = reportFor(false, null, [], [], true)
const reportLeaks = containsAnyNonce(JSON.stringify(draft), nonces)
checks.add("log.reportNoNonce", !reportLeaks)
const verified = verifiedCoverage(claims, completedGroups, checks.entries)
checks.add(
  "coverage.complete",
  cascadeCompleted && verified.length === claims.length,
  cascadeCompleted ? `${verified.length}/${claims.length}` : "run did not complete",
)
const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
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
