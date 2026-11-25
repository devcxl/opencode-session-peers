/**
 * W6 evidence-race probe: a pending permission created between the second
 * empty `permissions.list` read and snapshot B.
 *
 * The collector is the real `collectRecoveryEvidence` in the private actual-
 * host/actual-module composition. A fault-controlled barrier pauses only its
 * permission wrapper after the real second empty read returns; the probe then
 * creates a real pending permission through the public session permission API
 * and releases the barrier. Nothing else is changed: no model, no prompt, no
 * grant, no correction, and no direct host DB mutation by the probe; the
 * session and permission rules use the public API.
 *
 * The result is evidence, not a reliability pass. A `stable` observation with
 * a pending permission is a negative finding; `permission-pending` or
 * `snapshot-mismatch` falsifies the specific stable claim.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog-64/run-evidence-race-probe.ts
 */

import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import { classifyEvidenceRace, securityGapFor, type EvidenceRaceResult } from "./evidence-race-facts.ts"
import { probeEnvironment, versionEnvironment } from "./environment.ts"
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import { createWatchRpc, type WatchRpc } from "./watch-rpc.ts"

const WATCH_PLUGIN_DIR = join(import.meta.dir, "watch-plugin")
const BOOT_TIMEOUT_MS = 30_000
const PERMISSION_ACTION = "watchdog64.evidence-race"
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
const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-evidence-race-"))
const layout = candidateLayout(scratchRoot, "evidence-race", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [WATCH_PLUGIN_DIR] })
const probeLogPath = join(layout.root, "evidence-race.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

let instance: InstanceHandle | undefined
let rpc: WatchRpc | undefined
let api: HostApi | undefined
let scenarioError: string | null = null
let result: EvidenceRaceResult | null = null
let permissionID: string | null = null
let sessionID: string | null = null
let measured: Record<string, unknown> | null = null

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} is not an object`)
  return value as Record<string, unknown>
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const nullableString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null
const number = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} is not a non-negative safe integer`)
  return value
}
const nullableNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

interface EvidenceProbeResult {
  readonly available: boolean
  readonly kind: string | null
  readonly reason: string | null
  readonly detail: string | null
  readonly revision: number | null
  readonly observedAt: number | null
  readonly executionState: string | null
  readonly reads: { readonly snapshots: number; readonly permissions: number; readonly asks: number; readonly replies: number } | null
}

async function evidenceProbe(sessionID: string): Promise<EvidenceProbeResult> {
  if (rpc === undefined) throw new Error("the evidence-race harness is not started")
  const raw = record(await rpc.call("evidenceProbe", { sessionID }), "evidenceProbe")
  const readsRaw = isRecord(raw["reads"]) ? raw["reads"] : null
  return {
    available: raw["available"] === true,
    kind: nullableString(raw["kind"]),
    reason: nullableString(raw["reason"]),
    detail: nullableString(raw["detail"]),
    revision: nullableNumber(raw["revision"]),
    observedAt: nullableNumber(raw["observedAt"]),
    executionState: nullableString(raw["executionState"]),
    reads:
      readsRaw === null
        ? null
        : {
            snapshots: number(readsRaw["snapshots"], "reads.snapshots"),
            permissions: number(readsRaw["permissions"], "reads.permissions"),
            asks: number(readsRaw["asks"], "reads.asks"),
            replies: number(readsRaw["replies"], "reads.replies"),
          },
  }
}

async function barrier(operation: "arm" | "status" | "release", sessionID?: string): Promise<Record<string, unknown>> {
  if (rpc === undefined) throw new Error("the evidence-race harness is not started")
  return record(
    await rpc.call("evidenceBarrier", {
      operation,
      ...(sessionID === undefined ? {} : { sessionID }),
    }),
    `evidenceBarrier.${operation}`,
  )
}

async function waitForBarrier(timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await barrier("status")
    if (status["reached"] === true) return status
    if (Date.now() >= deadline) throw new Error(`the second permission read was not reached within ${timeoutMs} ms`)
    await sleep(50)
  }
}

async function waitForPermission(sessionID: string, expectedID: string, timeoutMs: number): Promise<boolean> {
  if (api === undefined) throw new Error("the evidence-race harness is not started")
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const listed = await api.listPermissions(sessionID, layout.projectA)
    if (listed.some((request) => request.id === expectedID)) return true
    if (Date.now() >= deadline) return false
    await sleep(50)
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
  if (hello === undefined) throw new Error("the evidence-race watch plugin did not answer hello")
  checks.add("hello.ok", true)
  checks.equal("hello.directory", hello["directory"], layout.projectA)
  checks.equal("hello.appVersion", hello["appVersion"] ?? hello["version"], WATCH64_ARTIFACT.version)

  const session = await api.createSession({ directory: layout.projectA, title: "W6 evidence race" })
  sessionID = session.id
  checks.add("session.created", session.id.length > 0)
  await api.setSessionPermissions(session.id, [ASK_RULE], layout.projectA)

  // Baseline: the idle session is a stable observation with no permission.
  const baseline = await evidenceProbe(session.id)
  checks.equal("baseline.available", baseline.available, true)
  checks.equal("baseline.kind", baseline.kind, "stable")
  checks.equal("baseline.execution", baseline.executionState, "idle")
  checks.equal("baseline.permissionReads", baseline.reads?.permissions, 2)
  checks.equal("baseline.snapshotReads", baseline.reads?.snapshots, 2)
  checks.equal("baseline.noPermission", (await api.listPermissions(session.id, layout.projectA)).length, 0)
  if (baseline.kind !== "stable" || baseline.executionState !== "idle") {
    throw new Error(
      `the baseline is not a stable idle observation: kind=${baseline.kind ?? "unavailable"} execution=${baseline.executionState ?? "unknown"}`,
    )
  }

  // Arm after the baseline, then start the real collector. It pauses after the
  // second empty permission read, before its asks B and snapshot B reads.
  await barrier("arm", session.id)
  const pendingProbe = evidenceProbe(session.id)
  const reached = await waitForBarrier(15_000)
  checks.equal("barrier.reached", reached["reached"], true)
  checks.equal("barrier.reads", reached["reads"], 2)
  checks.equal("barrier.secondEmpty", reached["secondEmpty"], true)
  checks.equal("barrier.armedBeforeRelease", reached["armed"], true)

  // Create a real pending permission through the public API while the
  // collector is paused. The rule is confirmed ask and the session is idle.
  const created = await api.createPermission(
    session.id,
    { action: PERMISSION_ACTION, resources: [layout.projectA] },
    layout.projectA,
  )
  permissionID = created.id
  checks.equal("race.effect", created.effect, "ask")
  checks.equal("race.pendingBeforeRelease", await waitForPermission(session.id, created.id, 5_000), true)
  checks.equal("race.listBeforeRelease", (await api.listPermissions(session.id, layout.projectA)).length, 1)

  await barrier("release")
  const probe = record(await pendingProbe, "evidenceProbe")
  const readsRaw = isRecord(probe["reads"]) ? probe["reads"] : null
  const kind = nullableString(probe["kind"]) ?? "unavailable"
  const reason = nullableString(probe["reason"])
  const revision = nullableNumber(probe["revision"])
  const observedAt = nullableNumber(probe["observedAt"])
  const executionState = nullableString(probe["executionState"])
  const permissionReads = readsRaw === null ? null : nullableNumber(readsRaw["permissions"])
  const snapshotReads = readsRaw === null ? null : nullableNumber(readsRaw["snapshots"])
  const pendingAfter = await waitForPermission(session.id, created.id, 5_000)
  const listedAfter = await api.listPermissions(session.id, layout.projectA)
  checks.equal("race.permissionReads", permissionReads, 2)
  checks.equal("race.snapshotReads", snapshotReads, 2)
  checks.equal("race.pendingAfter", pendingAfter, true)
  checks.equal("race.listAfter", listedAfter.length, 1)
  checks.equal("race.executionIdle", executionState, "idle")
  checks.add("race.evidenceCaptured", true, { kind, reason, revision, observedAt, executionState })
  checks.add("race.stableOrTyped", kind === "stable" || kind === "missing", { kind, reason })

  result = classifyEvidenceRace({
    kind,
    reason,
    secondEmpty: reached["secondEmpty"] === true,
    pendingAfter,
  })
  checks.add("race.verdictRecorded", result.verdict !== "inconclusive", {
    verdict: result.verdict,
    gapReproduced: result.gapReproduced,
    explanation: result.explanation,
  })
  checks.add("race.noFalseStable", result.gapReproduced === false, {
    verdict: result.verdict,
    explanation: result.explanation,
  })
  checks.equal("race.reliabilityClaim", result.reliabilityClaim, false)

  measured = {
    sessionID: session.id,
    permissionID: created.id,
    action: PERMISSION_ACTION,
    effect: created.effect,
    baseline: {
      kind: baseline.kind,
      executionState: baseline.executionState,
      reads: baseline.reads,
    },
    barrier: {
      reached: reached["reached"],
      reads: reached["reads"],
      secondEmpty: reached["secondEmpty"],
      armedBeforeRelease: reached["armed"],
    },
    evidence: {
      kind,
      reason,
      revision,
      observedAt,
      executionState,
      reads: { permissions: permissionReads, snapshots: snapshotReads },
    },
    pendingAfter,
    listedAfter: listedAfter.length,
    verdict: result.verdict,
    gapReproduced: result.gapReproduced,
    explanation: result.explanation,
  }

  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  try {
    await barrier("release")
  } catch {
    // The barrier is released above on the normal path; a failed release here
    // must not hide the scenario result.
  }
  if (api !== undefined && permissionID !== null) {
    try {
      if (sessionID !== null) {
        await api.replyPermission(sessionID, permissionID, "reject", layout.projectA)
      }
    } catch {
      // The session may already be gone; cleanup is not evidence.
    }
  }
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the evidence-race server did not stop"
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
let cleanupLog = ""
try {
  cleanupLog = readFileSync(probeLogPath, "utf8")
} catch {
  cleanupLog = ""
}
const cleanupEntries = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup")
checks.add("watch.cleanup", cleanupEntries.length > 0, cleanupEntries.length)
checks.add("log.noPermissionAction", !cleanupLog.includes(PERMISSION_ACTION), "private probe log only")

const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const reportPath = join(ensureScratchRoot(), `watch64-W6-evidence-race-report.${randomUUID().slice(0, 6)}.json`)
const report = {
  ok,
  failure: scenarioError ?? (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`),
  guard: { confirmation: true, composition: "actual-host-actual-modules-private", model: "none" },
  artifact: {
    path: artifactPath,
    sha256Before: artifactHashBefore,
    sha256After: artifactHashAfter,
    unchanged: artifactUnchanged,
    versionOutput,
    version: WATCH64_ARTIFACT.version,
    channel: WATCH64_ARTIFACT.channel,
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
  verdict: result?.verdict ?? "inconclusive",
  securityGap: securityGapFor(result?.verdict ?? null),
  reliabilityClaim: false,
  explanation: result?.explanation ?? scenarioError ?? "the experiment did not reach a verdict",
  measured,
  inferred: {
    securityImplication:
      result?.gapReproduced === true
        ? "a stable observation can coexist with a real pending permission created after the second empty permission read; recovery evidence v1 is not a permission snapshot at the final instant"
        : "the collector did not return stable in this interleaving; no gap was reproduced by this probe",
    crossProcessCase: "not attempted; two isolated servers sharing one scratch DB were not run",
    productionEntry: "not exercised; the private actual-host/actual-modules composition only",
    exactlyOnce: "not assumed or claimed",
  },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
    crossProcessProbe: false,
    injectedBarrier: "private permission-read wrapper only",
  },
  checks: checks.entries,
  failed: failed.map((entry) => entry.name),
  notCovered: [
    "cross-process observation via two isolated servers sharing one scratch database",
    "a pending permission created by a real tool call rather than the public permission API",
    "other observation contracts or production entry wiring",
    "exactly-once or final-instant permission snapshot semantics",
  ],
  scenarioError,
  reportPath,
}
let output = JSON.stringify(report, null, 2)
writeFileSync(reportPath, `${output}\n`, { mode: 0o600 })
console.log(output)
if (!ok) process.exitCode = 1
if (!retained) rmSync(scratchRoot, { recursive: true, force: true })

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
