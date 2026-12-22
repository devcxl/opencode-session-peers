/**
 * W2 isolated wait probe: real permission/form pending and clear.
 *
 * The waits are created through the frozen candidate's public HTTP routes, not
 * by writing its database or mutating plugin storage. Every scenario uses a
 * fresh scratch session with an ordinary alert task, a real pause and a real
 * quiesced TaskStopReport, so a previously confirmed generation cannot blur the
 * result. The private watch plugin supplies the actual recovery RPC and the
 * candidate evidence factory; no model turn, prompt, generation, interrupt or
 * steer is used.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog/64/run-wait-probe.ts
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
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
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
  captureInspection,
  captureWaitTask,
  containsAnyNonce,
  recoveryAttemptDecision,
  redactNonces,
  type SafeWaitTask,
} from "./wait-facts.ts"
import { W1_CANDIDATE_TUPLE } from "./watch-plugin/protocol.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const W2_GOAL = "W2 pending-clear probe"
const PERMISSION_ACTION = "watchdog64.wait-probe"
const FORM_TITLE = "W2 pending-clear form"
const FORM_FIELD = { key: "note", type: "string" as const, title: "Note", required: false }
const ASK_RULE: PermissionRule = { action: PERMISSION_ACTION, resource: "*", effect: "ask" }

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
    group: "wait",
    prefixes: ["hello.", "enroll."],
    requires: ["hello.ok", "enroll.ok", "hello.appName", "hello.appVersion"],
  },
  {
    name: "permission pending refuses review/prepare and clears",
    group: "wait",
    prefixes: ["permission.prepare."],
    requires: [
      "permission.prepare.pendingView",
      "permission.prepare.pendingPrepare",
      "permission.prepare.pendingFalse",
      "permission.prepare.inspectBefore",
      "permission.prepare.inspectNoChallenge",
      "permission.prepare.clear",
      "permission.prepare.confirm",
    ],
  },
  {
    name: "form pending refuses review/prepare and clears by reply and cancel",
    group: "wait",
    prefixes: ["form.reply.", "form.cancel."],
    requires: [
      "form.reply.pendingView",
      "form.reply.pendingPrepare",
      "form.reply.pendingFalse",
      "form.reply.inspectBefore",
      "form.reply.inspectNoChallenge",
      "form.reply.clear",
      "form.reply.confirm",
      "form.cancel.pendingPrepare",
      "form.cancel.pendingFalse",
      "form.cancel.inspectBefore",
      "form.cancel.inspectNoChallenge",
      "form.cancel.clear",
      "form.cancel.confirm",
    ],
  },
  {
    name: "permission confirm refusal keeps the prepared challenge unconsumed",
    group: "wait",
    prefixes: ["permission.confirm."],
    requires: [
      "permission.confirm.pendingReview",
      "permission.confirm.notConsumed",
      "permission.confirm.reprepared",
      "permission.confirm.confirmed",
      "permission.confirm.consumedAfterConfirm",
    ],
  },
  {
    name: "form confirm refusal keeps the prepared challenge unconsumed",
    group: "wait",
    prefixes: ["form.confirm."],
    requires: [
      "form.confirm.pendingReview",
      "form.confirm.notConsumed",
      "form.confirm.reprepared",
      "form.confirm.confirmed",
      "form.confirm.consumedAfterConfirm",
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
  "running-session pause/quiescence: every W2 task is idle, not-started, zero attempts",
  "peer ask/reply actions, scope/boot negatives, retry and execution states",
  "permission/form field-type matrix: one synthetic string field only",
  "permission save/always and deployment/cross-owner branches",
  "production recovery wiring, whitelist/tuple support and full #64 recovery",
]

const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-wait-"))
const layout = candidateLayout(scratchRoot, "wait", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [WATCH_PLUGIN_DIR] })
const probeLogPath = join(layout.root, "wait-probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

interface PausedTask {
  readonly label: string
  readonly sessionID: string
  readonly taskID: string
  readonly version: number
  readonly generation: number
  readonly attemptsUsed: number
}

interface InspectionFacts {
  readonly available: boolean
  readonly pendingReview: boolean | null
  readonly ownerMatches: boolean | null
  readonly task: SafeWaitTask | null
}

interface CallReport {
  readonly phase: string
  readonly facts: RecoveryFacts
  readonly snapshots: readonly SafeSnapshotSummary[]
}

interface RecoveryCallResult {
  readonly report: CallReport
  readonly task: SafeWaitTask | null
  /** Kept only in harness memory; never copied into the report or log. */
  readonly challenge: string | null
  readonly termsDigest: string | null
}

interface ScenarioReport {
  readonly label: string
  readonly sessionID: string
  readonly taskID: string
  pendingID: string | null
  readonly calls: CallReport[]
  readonly inspections: InspectionFacts[]
  /** Real stale retries only; an attempt-0 success keeps this at zero. */
  staleRetries: number
  taskBefore: SafeWaitTask | null
  taskAfter: SafeWaitTask | null
}

let instance: InstanceHandle | undefined
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let projectA = ""
let runtimeFacts: SafeRuntimeFacts | null = null
let activationID = ""
let scenarioError: string | null = null
let waitCompleted = false
let enrollGreen = false
const scenarios: ScenarioReport[] = []
const sessions: Record<string, string> = {}
/** Prepare nonces stay in memory only; the report and logs are checked for them. */
const nonces = new Set<string>()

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

function captureCall(call: Record<string, unknown>, phase: string): CallReport {
  return {
    phase,
    facts: captureRecoveryFacts({
      payload: call["payload"],
      evidence: call["evidence"],
      evidenceMissing: call["evidenceMissing"],
      portAvailable: call["portAvailable"],
      reads: call["reads"],
      runtime: runtimeFacts,
    }),
    snapshots: captureSnapshotSummaries(call["snapshots"]),
  }
}

async function openPausedTask(label: string): Promise<PausedTask> {
  if (api === undefined || rpc === undefined) throw new Error("the W2 harness is not started")
  const session = await api.createSession({ directory: projectA, title: `W2 ${label}` })
  sessions[label] = session.id
  checks.add(`sessions.created.${label}`, session.id.length > 0)
  const enrolled = record(
    await rpc.call("enroll", {
      callerSessionID: session.id,
      targetSessionID: session.id,
      requestID: `w2-${label}-enroll`,
      goal: W2_GOAL,
      mode: "alert",
    }),
    "enroll",
  )
  const enrollOutcome = record(enrolled["outcome"], "enroll.outcome")
  checks.equal(`enroll.ok.${label}`, enrollOutcome["ok"], true)
  if (enrollOutcome["ok"] === true && !enrollGreen) {
    enrollGreen = true
    checks.add("enroll.ok", true, label)
  }
  const enrolledTask = captureWaitTask(enrollOutcome["task"])
  if (enrolledTask === null) throw new Error(`${label}: enroll returned no task`)
  checks.equal(`enroll.state.${label}`, enrolledTask.watchState, "active")
  const paused = record(
    await rpc.call("pauseAndAwait", {
      callerSessionID: session.id,
      taskID: enrolledTask.taskID,
      expectedVersion: enrolledTask.version,
    }),
    "pause",
  )
  const pauseOutcome = record(paused["outcome"], "pause.outcome")
  checks.equal(`task.${label}.pauseOutcome`, pauseOutcome["ok"], true)
  const stop = isRecord(paused["stop"]) ? paused["stop"] : null
  checks.equal(`task.${label}.quiesced`, stop === null ? null : stop["quiesced"], true)
  checks.equal(`task.${label}.drained`, stop === null ? null : stop["drained"], true)
  const pausedTask = captureWaitTask(pauseOutcome["task"])
  if (pausedTask === null) throw new Error(`${label}: pause returned no task`)
  checks.equal(`task.${label}.paused`, pausedTask.watchState, "paused")
  checks.equal(`task.${label}.notStarted`, pausedTask.taskState, "not-started")
  checks.equal(`task.${label}.attemptsZero`, pausedTask.attemptsUsed, 0)
  return {
    label,
    sessionID: session.id,
    taskID: pausedTask.taskID,
    version: pausedTask.version,
    generation: pausedTask.generation,
    attemptsUsed: pausedTask.attemptsUsed,
  }
}

async function showTask(task: PausedTask): Promise<SafeWaitTask | null> {
  if (rpc === undefined) return null
  const response = record(await rpc.call("show", { sessionID: task.sessionID, taskID: task.taskID }), "show")
  return captureWaitTask(record(response["outcome"], "show.outcome")["task"])
}

async function refreshTask(task: PausedTask): Promise<PausedTask> {
  const shown = await showTask(task)
  if (shown === null) return task
  return {
    ...task,
    version: shown.version,
    generation: shown.generation,
    attemptsUsed: shown.attemptsUsed,
  }
}

async function inspect(task: PausedTask): Promise<InspectionFacts> {
  if (rpc === undefined) return { available: false, pendingReview: null, ownerMatches: null, task: null }
  const parsed = captureInspection(
    await rpc.call("inspect", { sessionID: task.sessionID, taskID: task.taskID }),
  )
  return {
    available: parsed.available,
    pendingReview: parsed.pendingReview,
    ownerMatches:
      parsed.available && parsed.ownerActivation !== null
        ? parsed.ownerActivation === activationID
        : null,
    task: parsed.task,
  }
}

async function recoveryCall(
  operation: "view" | "prepare" | "confirm",
  task: PausedTask,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<RecoveryCallResult> {
  if (rpc === undefined) throw new Error("the W2 harness is not started")
  const expectedVersion =
    typeof extra["expectedVersion"] === "number" ? extra["expectedVersion"] : task.version
  const response = record(
    await rpc.call("recovery", {
      operation,
      sessionID: task.sessionID,
      taskID: task.taskID,
      mode: "alert",
      intent: "resume-monitoring",
      ...(operation === "view" ? {} : { expectedVersion }),
      ...(typeof extra["challenge"] === "string" ? { challenge: extra["challenge"] } : {}),
      ...(typeof extra["termsDigest"] === "string" ? { termsDigest: extra["termsDigest"] } : {}),
    }),
    operation,
  )
  const payload = isRecord(response["payload"]) ? response["payload"] : null
  const challenge =
    typeof response["challenge"] === "string" && response["challenge"].length > 0
      ? response["challenge"]
      : null
  if (challenge !== null) nonces.add(challenge)
  return {
    report: captureCall(response, operation),
    task: payload === null ? null : captureWaitTask(payload["task"]),
    challenge,
    termsDigest:
      typeof response["termsDigest"] === "string" && response["termsDigest"].length > 0
        ? response["termsDigest"]
        : null,
  }
}

function bindingOf(task: SafeWaitTask | null): string {
  if (task === null) return "none"
  return `${task.version}/${task.generation}/${task.attemptsUsed}`
}

async function prepareAndConfirm(
  task: PausedTask,
  scenario: ScenarioReport,
  prefix: string,
): Promise<boolean> {
  let current = await refreshTask(task)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prepare = await recoveryCall("prepare", current)
    scenario.calls.push({ ...prepare.report, phase: `${prefix}.prepare${attempt === 0 ? "" : "-retry"}` })
    const prepareDecision = recoveryAttemptDecision({
      ok: prepare.report.facts.ok,
      stale: prepare.report.facts.failure?.code === "E_WATCH_STALE",
      attempt,
      maxAttempts: 2,
    })
    if (prepareDecision === "retry") {
      scenario.staleRetries += 1
      checks.add(`${prefix}.stalePrepare`, true)
      current = await refreshTask(task)
      continue
    }
    if (prepareDecision === "failed") {
      checks.equal(`${prefix}.prepare`, false, true)
      return false
    }
    checks.equal(`${prefix}.prepare`, true, true)
    if (prepare.task === null || prepare.challenge === null || prepare.termsDigest === null) {
      checks.fail(`${prefix}.prepareFields`, "no challenge or task in prepare")
      return false
    }
    const confirm = await recoveryCall("confirm", current, {
      expectedVersion: prepare.task.version,
      challenge: prepare.challenge,
      termsDigest: prepare.termsDigest,
    })
    scenario.calls.push({ ...confirm.report, phase: `${prefix}.confirm${attempt === 0 ? "" : "-retry"}` })
    const confirmDecision = recoveryAttemptDecision({
      ok: confirm.report.facts.ok,
      stale: confirm.report.facts.failure?.code === "E_WATCH_STALE",
      attempt,
      maxAttempts: 2,
    })
    if (confirmDecision === "succeeded") {
      checks.equal(`${prefix}.confirm`, true, true)
      return true
    }
    if (confirmDecision === "retry") {
      scenario.staleRetries += 1
      checks.add(`${prefix}.staleConfirm`, true)
      current = await refreshTask(task)
      continue
    }
    checks.equal(`${prefix}.confirm`, false, true)
    return false
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Scenario helpers                                                    */
/* ------------------------------------------------------------------ */

async function createPendingPermission(sessionID: string, label: string): Promise<string> {
  if (api === undefined) throw new Error("the W2 harness is not started")
  await api.setSessionPermissions(sessionID, [ASK_RULE], projectA)
  const created = await api.createPermission(
    sessionID,
    { action: PERMISSION_ACTION, resources: [projectA] },
    projectA,
  )
  checks.equal(`permission.${label}.effect`, created.effect, "ask")
  const listed = await api.listPermissions(sessionID, projectA)
  checks.add(`permission.${label}.list`, listed.some((item) => item.id === created.id))
  const got = await api.getPermission(sessionID, created.id, projectA)
  checks.equal(`permission.${label}.get`, got.id, created.id)
  return created.id
}

async function clearPendingPermission(
  sessionID: string,
  requestID: string,
  decision: "reject" | "once",
  label: string,
): Promise<void> {
  if (api === undefined) throw new Error("the W2 harness is not started")
  await api.replyPermission(sessionID, requestID, decision, projectA)
  const listed = await api.listPermissions(sessionID, projectA)
  checks.equal(`permission.${label}.clearList`, listed.length, 0)
}

async function createPendingForm(sessionID: string, label: string): Promise<string> {
  if (api === undefined) throw new Error("the W2 harness is not started")
  const created = await api.createForm(sessionID, { title: FORM_TITLE, fields: [FORM_FIELD] }, projectA)
  const listed = await api.listForms(sessionID, projectA)
  checks.add(`form.${label}.list`, listed.some((item) => item.id === created.id))
  const detail = await api.getForm(sessionID, created.id, projectA)
  checks.equal(`form.${label}.state`, detail.status, "pending")
  return created.id
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

async function permissionPrepareScenario(): Promise<void> {
  const task = await openPausedTask("permission-prepare")
  const scenario: ScenarioReport = {
    label: "permission-prepare",
    sessionID: task.sessionID,
    taskID: task.taskID,
    pendingID: null,
    calls: [],
    inspections: [],
    staleRetries: 0,
    taskBefore: await showTask(task),
    taskAfter: null,
  }
  scenarios.push(scenario)
  const before = scenario.taskBefore
  scenario.pendingID = await createPendingPermission(task.sessionID, "prepare")
  const beforePending = await inspect(task)
  scenario.inspections.push(beforePending)
  checks.equal("permission.prepare.inspectAvailable", beforePending.available, true)
  checks.equal("permission.prepare.inspectBefore", beforePending.pendingReview, false)

  const view = await recoveryCall("view", task)
  scenario.calls.push(view.report)
  checks.equal("permission.prepare.pendingView", view.report.facts.missingEvidence, "permission-pending")
  checks.add("permission.prepare.pendingViewNoChallenge", view.challenge === null)
  const prepare = await recoveryCall("prepare", task)
  scenario.calls.push(prepare.report)
  checks.equal("permission.prepare.pendingPrepare", prepare.report.facts.evidenceMissing, "permission-pending")
  checks.equal("permission.prepare.pendingFalse", prepare.report.facts.ok, false)
  checks.add("permission.prepare.pendingNoChallenge", prepare.challenge === null)
  checks.equal("permission.prepare.pendingPort", prepare.report.facts.portAvailable, true)
  checks.equal("permission.prepare.pendingSnapshots", prepare.report.facts.reads.snapshots, 2)
  const afterPending = await inspect(task)
  scenario.inspections.push(afterPending)
  checks.equal("permission.prepare.inspectAfterAvailable", afterPending.available, true)
  checks.equal("permission.prepare.inspectNoChallenge", afterPending.pendingReview, false)
  const stillPaused = await showTask(task)
  checks.equal("permission.prepare.stillPaused", stillPaused?.watchState, "paused")
  checks.equal("permission.prepare.binding", bindingOf(stillPaused), bindingOf(before))

  await clearPendingPermission(task.sessionID, scenario.pendingID, "reject", "prepare")
  const refreshed = await refreshTask(task)
  const ok = await prepareAndConfirm(refreshed, scenario, "permission.prepare.clear")
  checks.equal("permission.prepare.clear", ok, true)
  const after = await showTask(task)
  scenario.taskAfter = after
  checks.equal("permission.prepare.confirm", after?.generation, task.generation + 1)
  checks.equal("permission.prepare.owner", after?.watchState, "active")
}

async function formScenario(clear: "reply" | "cancel"): Promise<void> {
  const label = clear === "reply" ? "form-reply" : "form-cancel"
  const prefix = clear === "reply" ? "form.reply" : "form.cancel"
  const task = await openPausedTask(label)
  const scenario: ScenarioReport = {
    label,
    sessionID: task.sessionID,
    taskID: task.taskID,
    pendingID: null,
    calls: [],
    inspections: [],
    staleRetries: 0,
    taskBefore: await showTask(task),
    taskAfter: null,
  }
  scenarios.push(scenario)
  const before = scenario.taskBefore
  scenario.pendingID = await createPendingForm(task.sessionID, clear)
  const beforePending = await inspect(task)
  scenario.inspections.push(beforePending)
  checks.equal(`${prefix}.inspectAvailable`, beforePending.available, true)
  checks.equal(`${prefix}.inspectBefore`, beforePending.pendingReview, false)

  const view = await recoveryCall("view", task)
  scenario.calls.push(view.report)
  checks.equal(`${prefix}.pendingView`, view.report.facts.missingEvidence, "forms-pending")
  const prepare = await recoveryCall("prepare", task)
  scenario.calls.push(prepare.report)
  checks.equal(`${prefix}.pendingPrepare`, prepare.report.facts.evidenceMissing, "forms-pending")
  checks.equal(`${prefix}.pendingFalse`, prepare.report.facts.ok, false)
  checks.add(`${prefix}.pendingNoChallenge`, prepare.challenge === null)
  checks.equal(`${prefix}.pendingSnapshots`, prepare.report.facts.reads.snapshots, 2)
  const afterPending = await inspect(task)
  scenario.inspections.push(afterPending)
  checks.equal(`${prefix}.inspectAfterAvailable`, afterPending.available, true)
  checks.equal(`${prefix}.inspectNoChallenge`, afterPending.pendingReview, false)
  const stillPaused = await showTask(task)
  checks.equal(`${prefix}.stillPaused`, stillPaused?.watchState, "paused")
  checks.equal(`${prefix}.binding`, bindingOf(stillPaused), bindingOf(before))

  if (api === undefined) throw new Error("the W2 harness is not started")
  if (scenario.pendingID === null) throw new Error(`${prefix}: no pending form id`)
  if (clear === "reply") await api.replyForm(task.sessionID, scenario.pendingID, { note: "clear" }, projectA)
  else await api.cancelForm(task.sessionID, scenario.pendingID, projectA)
  const listed = await api.listForms(task.sessionID, projectA)
  checks.equal(`${prefix}.clearList`, listed.length, 0)
  const detail = await api.getForm(task.sessionID, scenario.pendingID, projectA)
  checks.equal(`${prefix}.clearState`, detail.status, clear === "reply" ? "answered" : "cancelled")

  const refreshed = await refreshTask(task)
  const ok = await prepareAndConfirm(refreshed, scenario, `${prefix}.clear`)
  checks.equal(`${prefix}.clear`, ok, true)
  const after = await showTask(task)
  scenario.taskAfter = after
  checks.equal(`${prefix}.confirm`, after?.generation, task.generation + 1)
}

async function permissionConfirmScenario(): Promise<void> {
  const task = await openPausedTask("permission-confirm")
  const scenario: ScenarioReport = {
    label: "permission-confirm",
    sessionID: task.sessionID,
    taskID: task.taskID,
    pendingID: null,
    calls: [],
    inspections: [],
    staleRetries: 0,
    taskBefore: await showTask(task),
    taskAfter: null,
  }
  scenarios.push(scenario)
  const before = scenario.taskBefore

  const first = await recoveryCall("prepare", task)
  scenario.calls.push({ ...first.report, phase: "prepared" })
  checks.equal("permission.confirm.prepared", first.report.facts.ok, true)
  if (first.task === null || first.challenge === null || first.termsDigest === null) {
    checks.fail("permission.confirm.preparedFields", "no challenge or task in prepare")
    return
  }
  const firstChallenge = first.challenge
  const beforePending = await inspect(task)
  scenario.inspections.push(beforePending)
  checks.equal("permission.confirm.inspectBeforeAvailable", beforePending.available, true)
  checks.equal("permission.confirm.pendingReview", beforePending.pendingReview, true)
  checks.equal("permission.confirm.ownerBefore", beforePending.ownerMatches, true)
  checks.equal("permission.confirm.bindingBefore", bindingOf(beforePending.task), bindingOf(before))

  scenario.pendingID = await createPendingPermission(task.sessionID, "confirm")
  const refused = await recoveryCall("confirm", task, {
    expectedVersion: first.task.version,
    challenge: first.challenge,
    termsDigest: first.termsDigest,
  })
  scenario.calls.push({ ...refused.report, phase: "refused" })
  checks.equal("permission.confirm.refused", refused.report.facts.ok, false)
  checks.equal("permission.confirm.refusedReason", refused.report.facts.evidenceMissing, "permission-pending")
  checks.add("permission.confirm.refusedNoNewChallenge", refused.challenge === null)

  const afterRefusal = await inspect(task)
  scenario.inspections.push(afterRefusal)
  checks.equal("permission.confirm.inspectRefusedAvailable", afterRefusal.available, true)
  checks.equal("permission.confirm.notConsumed", afterRefusal.pendingReview, true)
  checks.equal("permission.confirm.bindingAfterRefusal", bindingOf(afterRefusal.task), bindingOf(before))
  checks.equal("permission.confirm.stateAfterRefusal", afterRefusal.task?.watchState, "paused")

  await clearPendingPermission(task.sessionID, scenario.pendingID, "once", "confirm")
  const afterClear = await inspect(task)
  scenario.inspections.push(afterClear)
  checks.equal("permission.confirm.inspectClearAvailable", afterClear.available, true)
  checks.equal("permission.confirm.stillOpenAfterClear", afterClear.pendingReview, true)

  const refreshed = await refreshTask(task)
  const second = await recoveryCall("prepare", refreshed)
  scenario.calls.push({ ...second.report, phase: "reprepared" })
  checks.equal("permission.confirm.reprepared", second.report.facts.ok, true)
  if (second.task === null || second.challenge === null || second.termsDigest === null) {
    checks.fail("permission.confirm.repreparedFields", "no challenge or task in second prepare")
    return
  }
  checks.add("permission.confirm.newNonce", second.challenge !== firstChallenge)
  const beforeConfirm = await inspect(task)
  scenario.inspections.push(beforeConfirm)
  checks.equal("permission.confirm.inspectRepreparedAvailable", beforeConfirm.available, true)
  checks.equal("permission.confirm.repreparedPendingReview", beforeConfirm.pendingReview, true)
  checks.equal("permission.confirm.repreparedOwner", beforeConfirm.ownerMatches, true)

  const confirmed = await recoveryCall("confirm", refreshed, {
    expectedVersion: second.task.version,
    challenge: second.challenge,
    termsDigest: second.termsDigest,
  })
  scenario.calls.push({ ...confirmed.report, phase: "confirmed" })
  checks.equal("permission.confirm.confirmed", confirmed.report.facts.ok, true)
  const afterConfirm = await inspect(task)
  scenario.inspections.push(afterConfirm)
  checks.equal("permission.confirm.inspectAfterAvailable", afterConfirm.available, true)
  checks.equal("permission.confirm.consumedAfterConfirm", afterConfirm.pendingReview, false)
  const after = await showTask(task)
  scenario.taskAfter = after
  checks.equal("permission.confirm.newGeneration", after?.generation, task.generation + 1)
  checks.equal("permission.confirm.active", after?.watchState, "active")
}

async function formConfirmScenario(): Promise<void> {
  const task = await openPausedTask("form-confirm")
  const scenario: ScenarioReport = {
    label: "form-confirm",
    sessionID: task.sessionID,
    taskID: task.taskID,
    pendingID: null,
    calls: [],
    inspections: [],
    staleRetries: 0,
    taskBefore: await showTask(task),
    taskAfter: null,
  }
  scenarios.push(scenario)
  const before = scenario.taskBefore

  const first = await recoveryCall("prepare", task)
  scenario.calls.push({ ...first.report, phase: "prepared" })
  checks.equal("form.confirm.prepared", first.report.facts.ok, true)
  if (first.task === null || first.challenge === null || first.termsDigest === null) {
    checks.fail("form.confirm.preparedFields", "no challenge or task in prepare")
    return
  }
  const firstChallenge = first.challenge
  const beforePending = await inspect(task)
  scenario.inspections.push(beforePending)
  checks.equal("form.confirm.inspectBeforeAvailable", beforePending.available, true)
  checks.equal("form.confirm.pendingReview", beforePending.pendingReview, true)
  checks.equal("form.confirm.ownerBefore", beforePending.ownerMatches, true)
  checks.equal("form.confirm.bindingBefore", bindingOf(beforePending.task), bindingOf(before))

  scenario.pendingID = await createPendingForm(task.sessionID, "confirm")
  const refused = await recoveryCall("confirm", task, {
    expectedVersion: first.task.version,
    challenge: first.challenge,
    termsDigest: first.termsDigest,
  })
  scenario.calls.push({ ...refused.report, phase: "refused" })
  checks.equal("form.confirm.refused", refused.report.facts.ok, false)
  checks.equal("form.confirm.refusedReason", refused.report.facts.evidenceMissing, "forms-pending")
  checks.add("form.confirm.refusedNoNewChallenge", refused.challenge === null)

  const afterRefusal = await inspect(task)
  scenario.inspections.push(afterRefusal)
  checks.equal("form.confirm.inspectRefusedAvailable", afterRefusal.available, true)
  checks.equal("form.confirm.notConsumed", afterRefusal.pendingReview, true)
  checks.equal("form.confirm.bindingAfterRefusal", bindingOf(afterRefusal.task), bindingOf(before))
  checks.equal("form.confirm.stateAfterRefusal", afterRefusal.task?.watchState, "paused")

  if (api === undefined) throw new Error("the W2 harness is not started")
  if (scenario.pendingID === null) throw new Error("form.confirm: no pending form id")
  await api.replyForm(task.sessionID, scenario.pendingID, { note: "clear" }, projectA)
  const listed = await api.listForms(task.sessionID, projectA)
  checks.equal("form.confirm.clearList", listed.length, 0)
  const detail = await api.getForm(task.sessionID, scenario.pendingID, projectA)
  checks.equal("form.confirm.clearState", detail.status, "answered")
  const afterClear = await inspect(task)
  scenario.inspections.push(afterClear)
  checks.equal("form.confirm.inspectClearAvailable", afterClear.available, true)
  checks.equal("form.confirm.stillOpenAfterClear", afterClear.pendingReview, true)

  const refreshed = await refreshTask(task)
  const second = await recoveryCall("prepare", refreshed)
  scenario.calls.push({ ...second.report, phase: "reprepared" })
  checks.equal("form.confirm.reprepared", second.report.facts.ok, true)
  if (second.task === null || second.challenge === null || second.termsDigest === null) {
    checks.fail("form.confirm.repreparedFields", "no challenge or task in second prepare")
    return
  }
  checks.add("form.confirm.newNonce", second.challenge !== firstChallenge)
  const beforeConfirm = await inspect(task)
  scenario.inspections.push(beforeConfirm)
  checks.equal("form.confirm.inspectRepreparedAvailable", beforeConfirm.available, true)
  checks.equal("form.confirm.repreparedPendingReview", beforeConfirm.pendingReview, true)
  checks.equal("form.confirm.repreparedOwner", beforeConfirm.ownerMatches, true)

  const confirmed = await recoveryCall("confirm", refreshed, {
    expectedVersion: second.task.version,
    challenge: second.challenge,
    termsDigest: second.termsDigest,
  })
  scenario.calls.push({ ...confirmed.report, phase: "confirmed" })
  checks.equal("form.confirm.confirmed", confirmed.report.facts.ok, true)
  const afterConfirm = await inspect(task)
  scenario.inspections.push(afterConfirm)
  checks.equal("form.confirm.inspectAfterAvailable", afterConfirm.available, true)
  checks.equal("form.confirm.consumedAfterConfirm", afterConfirm.pendingReview, false)
  const after = await showTask(task)
  scenario.taskAfter = after
  checks.equal("form.confirm.newGeneration", after?.generation, task.generation + 1)
  checks.equal("form.confirm.active", after?.watchState, "active")
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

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
  if (hello === undefined) throw new Error("the W2 watch plugin did not answer hello")
  checks.add("hello.ok", true)
  activationID = string(hello["activationID"], "hello.activationID")
  runtimeFacts = captureRuntimeFacts(hello["runtime"])
  if (runtimeFacts === null) throw new Error("hello.runtime is not a complete safe runtime tuple")
  checks.equal("hello.appName", runtimeFacts.appName, "cli")
  checks.equal("hello.appVersion", runtimeFacts.appVersion, WATCH64_ARTIFACT.version)
  checks.equal("hello.candidateTuple", W1_CANDIDATE_TUPLE, `cli/${WATCH64_ARTIFACT.version}/linux/x64`)

  await permissionPrepareScenario()
  await formScenario("reply")
  await formScenario("cancel")
  await permissionConfirmScenario()
  await formConfirmScenario()

  const diagnostics = record(await rpc.call("diagnostics", {}), "diagnostics")
  checks.equal("queue.zero", diagnostics["deliverySends"], 0)
  const logText = readFileSync(probeLogPath, "utf8")
  checks.equal("log.noGoal", logText.includes(W2_GOAL), false)
  checks.add("log.probeNoNonce", !containsAnyNonce(logText, nonces))

  waitCompleted = true
  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W2 server did not stop"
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

// A call with no data or an unknown snapshot is not an empty inbox.
const perCallReads = scenarios.every(
  (scenario) =>
    scenario.calls.length > 0 &&
    scenario.calls.every(
      (call) =>
        call.facts.reads.snapshots === 2 &&
        call.facts.reads.permissions === 2 &&
        call.facts.reads.asks === 2,
    ),
)
checks.add("reads.perCall222", perCallReads)
const noInboxItems = scenarios.every(
  (scenario) =>
    scenario.calls.length > 0 &&
    scenario.calls.every(
      (call) =>
        call.snapshots.length === 2 &&
        call.snapshots.every(
          (snapshot) => snapshot.kind === "available" && snapshot.inboxCount === 0,
        ),
    ),
)
checks.add("queue.noInboxItems", noInboxItems)

const completedGroups = new Set<CoverageGroup>(["isolation"])
if (waitCompleted) completedGroups.add("wait")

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
    realHostHttpWaits: true,
    matrix: {
      planned: ["permission-prepare", "form-reply", "form-cancel", "permission-confirm", "form-confirm"],
      executed: scenarios.map((scenario) => scenario.label),
      completed: waitCompleted,
    },
  },
  facts: { scenarios },
  scenarioError,
})

// Scan the same report shape before it can reach stdout. A leak is a failed
// check and the printed text is redacted; a check detail never carries a nonce.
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
