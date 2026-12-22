/**
 * #64 read-only observation probe against the built candidate host.
 *
 * This is NOT a production whitelist or a tuple-support claim. It loads a
 * throwaway project plugin into an isolated `opencode serve` and calls the real
 * `ctx.session.observe` contract. The default `core` run prepares no model
 * request at all; the optional `journal` run admits one real input with
 * `resume:false` and never wakes execution.
 *
 * Requires explicit confirmation:
 *   WATCH64_PROBE_CONFIRM=1 bun scripts/research/watchdog/64/run-probe.ts
 * Optional:
 *   WATCH64_PROBE_SCENARIOS=core|journal|all
 *   WATCH64_KEEP_SCRATCH=1
 *   WATCH64_OPENCODE_BIN=/absolute/same/hashed/artifact
 *
 * The live/default service is never discovered, started, restarted or written.
 * The live registry is hashed before and after; the isolated instance is a
 * plain `serve` with fresh XDG/HOME/TMPDIR and a random loopback port.
 */

import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readLiveService, MISSING } from "../../../harness/isolation.ts"
import { prepareScratch, startInstance, type InstanceHandle } from "../../../harness/instance.ts"
import { candidateLayout } from "../61/candidate-layout.ts"
import { defaultScratchRoot, projectConfigText, serviceJsonPath } from "../../../harness/paths.ts"
import {
  WATCH64_ARTIFACT,
  artifactPathFrom,
  confirmationIssue,
  expectedDatabaseFilename,
  hashFile,
  hashMatches,
  normalizeVersionOutput,
  versionIssue,
} from "./artifact.ts"
import { Checks } from "./checks.ts"
import { InstanceLedger, stopOrThrow } from "./cleanup.ts"
import { verifiedCoverage, type CoverageClaim, type CoverageGroup } from "./coverage.ts"
import { probeEnvironment, scenariosFromValue, versionEnvironment } from "./environment.ts"
import { createHostApi } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import { createProbeRpc } from "./rpc.ts"
import { runCoreScenarios } from "./scenarios-core.ts"
import { runJournalScenarios } from "./scenarios-journal.ts"
import { runTypedScenarios } from "./scenarios-typed.ts"
import { runRestartScenarios } from "./scenarios-restart.ts"
import {
  waitHello,
  type CoreFacts,
  type ScenarioContext,
  type SessionRegistry,
} from "./scenario-support.ts"
import { openJournalSentinel, type JournalSentinel } from "./sentinel.ts"

const PROBE_PLUGIN_DIR = join(import.meta.dir, "probe-plugin")
const BOOT_TIMEOUT_MS = 30_000

interface Report {
  ok: boolean
  failure: string | null
  guard: { confirmation: true; scenarios: readonly string[] }
  artifact: {
    path: string
    sha256: string
    versionOutput: string
    version: string
    channel: string
    databaseFilename: string
  }
  isolation: {
    liveServiceDigestBefore: string
    liveServiceDigestAfter: string
    liveServiceUntouched: boolean
    serviceJsonState: "missing" | "present"
    servers: readonly {
      phase: string
      pid: number
      port: number
      stopped: boolean
      portClosed: boolean
      observed: string
      attempts: number
      confirmed: boolean
    }[]
  }
  resources: {
    scratchRoot: string
    database: string
    probeLog: string
    serverLog: string
    retained: boolean
  }
  sessions: SessionRegistry
  checks: readonly {
    name: string
    ok: boolean
    detail: string | null
  }[]
  failed: readonly string[]
  coverage: {
    planned: readonly string[]
    verified: readonly string[]
    notCovered: readonly string[]
  }
  manifest: {
    versionHashChecked: true
    runtimeVersionObserved: boolean
    promptAdmission: "none" | "resume:false-only-observed"
    modelRequestMeasured: false
    externalModelEndpointMeasured: false
    productionPluginWhitelisted: false
    controlOnlyMoveObserved: boolean
  }
  scenarioError: string | null
}

const confirmation = confirmationIssue(process.env)
if (confirmation !== undefined) {
  console.error(confirmation)
  process.exit(2)
}

const scenarios = scenariosFromValue(process.env["WATCH64_PROBE_SCENARIOS"])
const core = scenarios.has("core")
const journal = scenarios.has("journal")
const typed = scenarios.has("typed")

const artifactChoice = artifactPathFrom(process.env)
if ("issue" in artifactChoice) {
  console.error(artifactChoice.issue)
  process.exit(2)
}
const artifactPath = artifactChoice.path

const artifactProblems: string[] = []
try {
  const stats = statSync(artifactPath)
  if (!stats.isFile()) artifactProblems.push("the artifact path is not a regular file")
} catch (error) {
  artifactProblems.push(`the artifact is not readable: ${error instanceof Error ? error.message : String(error)}`)
}
let artifactHash = ""
if (artifactProblems.length === 0) {
  artifactHash = await hashFile(artifactPath)
  if (!hashMatches(artifactHash)) artifactProblems.push(`artifact sha256 is ${artifactHash}, expected ${WATCH64_ARTIFACT.sha256}`)
}
let artifactVersion = ""
if (artifactProblems.length === 0) {
  try {
    artifactVersion = normalizeVersionOutput(
      execFileSync(artifactPath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
    )
  } catch (error) {
    artifactProblems.push(`artifact --version failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const issue = versionIssue(artifactVersion)
  if (issue !== undefined) artifactProblems.push(issue)
}
if (artifactProblems.length > 0) {
  console.error(JSON.stringify({ ok: false, artifact: { path: artifactPath, hash: artifactHash || null }, problems: artifactProblems }, null, 2))
  process.exit(2)
}

const checks = new Checks()
const sessions: SessionRegistry = {}
const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-observation-"))
const layout = candidateLayout(scratchRoot, "observation", WATCH64_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [PROBE_PLUGIN_DIR] })
// A stable third placement for the move-control scenario. The source stays
// loaded so the host can admit and deliver the internal move control item; no
// user prompt is involved.
const projectC = join(layout.root, "project-c")
mkdirSync(join(projectC, ".opencode"), { recursive: true, mode: 0o700 })
writeFileSync(join(projectC, ".opencode", "opencode.json"), projectConfigText([PROBE_PLUGIN_DIR]))
const probeLogPath = join(layout.root, "probe.jsonl")
const baseEnvironment = probeEnvironment(process.env, layout.root, probeLogPath)
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)

let instance: InstanceHandle | undefined
let sentinel: JournalSentinel | undefined
let scenarioError: string | null = null
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())
let coreFacts: CoreFacts | undefined
let journalSentinel: string | undefined
let runtimeVersionObserved = false
let coreCompleted = false
let journalCompleted = false
let typedCompleted = false
let restartCompleted = false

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
  sentinel = openJournalSentinel(layout.database)
  const api = createHostApi(instance.url, password)
  const rpcAt = (directory: string) => {
    if (instance === undefined) throw new Error("the isolated instance is not running")
    return createProbeRpc(instance.url, instance.password, directory)
  }
  const ctx: ScenarioContext = {
    api,
    rpcAt,
    checks,
    sentinel,
    logPath: probeLogPath,
    projectA: layout.projectA,
    projectB: layout.projectB,
    projectC,
    sessions,
  }

  await api.loadLocation(layout.projectA)
  await api.loadLocation(layout.projectB)
  await api.loadLocation(projectC)
  const hello = await waitHello(ctx, layout.projectA)
  runtimeVersionObserved = hello.version === WATCH64_ARTIFACT.version
  checks.add("hello.a.version", hello.version === WATCH64_ARTIFACT.version, hello.version)
  checks.add("hello.a.channel", hello.channel === WATCH64_ARTIFACT.channel, hello.channel)
  checks.add("hello.a.directory", hello.directory === layout.projectA, hello.directory)

  if (core) {
    coreFacts = await runCoreScenarios(ctx)
    coreCompleted = true
  }
  if (journal) {
    journalSentinel = (await runJournalScenarios(ctx)).sentinel
    journalCompleted = true
  }
  if (typed) {
    await runTypedScenarios(ctx)
    typedCompleted = true
  }

  await stopOrThrow(ledger, instance, "phase-1")
  instance = undefined

  const cleanupsA = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup" && entry.directory === layout.projectA)
  const cleanupsB = readProbeLog(probeLogPath).filter((entry) => entry.kind === "cleanup" && entry.directory === layout.projectB)
  checks.add("stop.cleanupA", cleanupsA.length >= 1, cleanupsA.length)
  checks.add("stop.cleanupB", cleanupsB.length >= 1, cleanupsB.length)

  if (core && coreFacts !== undefined) {
    const restartPassword = `watch64-${randomUUID()}`
    instance = await startInstance({
      layout,
      password: restartPassword,
      opencodeBin: artifactPath,
      bootTimeoutMs: BOOT_TIMEOUT_MS,
      env: baseEnvironment,
    })
    ledger.add("phase-2", instance)
    const restartApi = createHostApi(instance.url, restartPassword)
    const restartRpc = (directory: string) => {
      if (instance === undefined) throw new Error("the restarted instance is not running")
      return createProbeRpc(instance.url, instance.password, directory)
    }
    const restartContext: ScenarioContext = {
      api: restartApi,
      rpcAt: restartRpc,
      checks,
      sentinel: sentinel!,
      logPath: probeLogPath,
      projectA: layout.projectA,
      projectB: layout.projectB,
      projectC,
      sessions,
    }
    await restartApi.loadLocation(layout.projectA)
    await runRestartScenarios(restartContext, coreFacts)
    restartCompleted = true
    await stopOrThrow(ledger, instance, "phase-2")
    instance = undefined
  }
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  const finalCleanup = await ledger.stopUnconfirmed()
  instance = undefined
  if (!finalCleanup.confirmed) {
    const remaining = ledger.unconfirmed.map((record) => ({
      phase: record.phase,
      pid: record.handle.pid,
      attempts: record.attempts,
      last: record.last,
    }))
    scenarioError ??= `server cleanup was not confirmed: ${remaining
      .map((record) => `${record.phase} pid ${record.pid}`)
      .join(", ")}`
    checks.add("isolation.cleanupConfirmed", false, remaining)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
  try {
    sentinel?.close()
  } catch {
    // A read-only sentinel close failure must not hide the real report.
  }
}

const serverRecords = ledger.records.map((record) => ({
  phase: record.phase,
  pid: record.handle.pid,
  port: record.handle.port,
  stopped: record.last?.stopped ?? false,
  portClosed: record.last?.portClosed ?? false,
  observed: record.last?.observed ?? "not stopped",
  attempts: record.attempts,
  confirmed: record.state === "stopped",
}))

const liveAfter = readLiveService(liveServicePath)
const liveUntouched = liveBefore.digest === liveAfter.digest
for (const server of serverRecords)
  checks.add(`isolation.stop.${server.phase}`, server.confirmed, {
    attempts: server.attempts,
    stopped: server.stopped,
    portClosed: server.portClosed,
    observed: server.observed,
  })
checks.add(
  "isolation.allServersStopped",
  ledger.unconfirmed.length === 0,
  ledger.unconfirmed.map((record) => ({ phase: record.phase, pid: record.handle.pid, attempts: record.attempts })),
)
checks.add("isolation.liveServiceUntouched", liveUntouched, {
  before: liveBefore.digest,
  after: liveAfter.digest,
})

if (journalSentinel !== undefined) {
  let logText = ""
  try {
    logText = readFileSync(probeLogPath, "utf8")
  } catch {
    logText = ""
  }
  checks.add("leak.probeLog", !logText.includes(journalSentinel))
  checks.add("leak.reportText", !JSON.stringify(checks.entries).includes(journalSentinel))
}

const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const claims: readonly CoverageClaim[] = [
  {
    name: "real ctx.session.observe in the candidate artifact",
    group: "isolation",
    prefixes: ["hello."],
    requires: ["hello.a.version"],
  },
  {
    name: "zero-prompt idle baseline: contract 1, boot+incarnation, read-only location",
    group: "core",
    prefixes: ["baseline.", "db.baseline.", "db.tables", "db.journalColumns", "db.headColumns"],
    requires: ["baseline.available", "baseline.inbox.ordinal"],
  },
  {
    name: "snapshot cursor/ordinal and exact inbox coverage",
    group: "core",
    prefixes: ["baseline.cursor", "db.baseline.nextSeq", "journal.after.ordinal", "restart.nextOrdinal"],
    requires: ["baseline.coverage"],
  },
  {
    name: "journal tables are metadata-only",
    group: "core",
    prefixes: ["db.journalColumns", "db.headColumns", "journal.rowColumns"],
    requires: ["db.journalColumns", "db.headColumns"],
  },
  {
    name: "session-missing fails closed",
    group: "core",
    prefixes: ["missing."],
    requires: ["missing.reason"],
  },
  {
    name: "cross-location fails closed",
    group: "core",
    prefixes: ["crossLocation.", "movedAtB."],
    requires: ["crossLocation.reason", "movedAtB.available"],
  },
  {
    name: "started/succeeded transitions from the control-only move path",
    group: "core",
    prefixes: ["move.started", "move.succeeded", "move.controlWakeObserved"],
    requires: ["move.controlWakeObserved"],
  },
  {
    name: "move control item, barrier and journal rows",
    group: "core",
    prefixes: ["move."],
    requires: ["move.barrierCount", "move.rowMatches", "move.controlEnqueue", "move.controlDeliver"],
  },
  {
    name: "delete barrier, missing session, journal survival",
    group: "core",
    prefixes: ["delete.", "afterDelete."],
    requires: ["delete.barrierCount", "delete.rowMatches", "afterDelete.reason"],
  },
  {
    name: "close before iteration, abort and iterator return",
    group: "core",
    prefixes: ["preAborted.", "abort.", "return.", "neverIterated."],
    requires: ["abort.ended", "return.returned", "neverIterated.closed"],
  },
  {
    name: "location eviction invalidates the baseline",
    group: "core",
    prefixes: ["evict."],
    requires: ["evict.cleanupLogged", "evict.baselineInvalidated"],
  },
  {
    name: "process restart changes boot and cold baseline is exact",
    group: "restart",
    prefixes: ["restart."],
    requires: ["restart.bootChanged", "restart.available"],
  },
  {
    name: "live service registry untouched",
    group: "isolation",
    prefixes: ["isolation."],
    requires: ["isolation.liveServiceUntouched", "isolation.allServersStopped"],
  },
  {
    name: "real S1 typed port returns available idle metadata on the candidate",
    group: "typed",
    prefixes: ["typed.hello", "typed.created", "typed.first"],
    requires: [
      "typed.first.read",
      "typed.first.kind",
      "typed.first.contract",
      "typed.first.location",
      "typed.first.coverage",
    ],
  },
  {
    name: "two fresh typed reads open and close two handles",
    group: "typed",
    prefixes: ["typed.second", "typed.twoReads"],
    requires: ["typed.twoReads.opens", "typed.twoReads.closes", "typed.twoReads.pending"],
  },
  {
    name: "typed missing/cross-location fail closed and owning location is available",
    group: "typed",
    prefixes: ["typed.missing", "typed.cross", "typed.owning"],
    requires: ["typed.missing.reason", "typed.cross.reason", "typed.owning.kind"],
  },
  {
    name: "real user admission with enqueue/delivery/cancel journal rows",
    group: "journal",
    prefixes: [
      "journal.enqueue",
      "journal.delivery",
      "journal.cancel",
      "journal.ops",
      "journal.order",
      "journal.row",
      "journal.head",
      "journal.integrity",
      "journal.inbox",
      "journal.after",
    ],
    requires: ["journal.admitted.id", "journal.head"],
  },
  {
    name: "no prompt/input sentinel in events, rows or probe log",
    group: "journal",
    prefixes: ["journal.sentinel", "journal.admitted", "leak."],
    requires: ["journal.sentinelInEvents", "journal.sentinelInRows", "leak.probeLog"],
  },
]
const notCovered = [
  "form/permission pending-clear: the frozen host has public no-model HTTP entries (session form create/reply/cancel and session permission create/reply), but the current core/journal/typed scenarios do not exercise them; deferred to W2",
  "model-work transitions, retry, and delivery of a real user/compaction input: the control move `deliver` row is covered, but these require a real turn or provider failure",
  "permission request matrix (create/list/reply) deferred to W2; session-peers peer asks/replies need actual action composition, not the host public API",
  "execution starting/running/suspended and aborting while host initialization is blocked",
  "typed late abort, close timeout and quarantine: pure S1 tests only; the candidate typed run makes no stream/subscriber count claim",
  "full session-peers ordinary/cascade -> source -> rebind, no-extra-queue recovery, #61/#63 integration and UI",
  "production adapter wiring, whitelist, tuple support, live/default service and a stable release channel",
  "real multi-process concurrency, power-loss/exactly-once and GC/retention",
  "an internal transition-subscriber count: the plugin context exposes none",
]
const completedGroups = new Set<CoverageGroup>(["isolation"])
if (coreCompleted) completedGroups.add("core")
if (journalCompleted) completedGroups.add("journal")
if (typedCompleted) completedGroups.add("typed")
if (restartCompleted) completedGroups.add("restart")
const verified = verifiedCoverage(claims, completedGroups, checks.entries)
const controlOnlyMoveObserved = [
  "move.controlWakeObserved",
  "move.controlEnqueue",
  "move.controlDeliver",
  "move.noUserInput",
].every((name) => checks.entries.some((entry) => entry.name === name && entry.ok))
const journalAdmissionObserved = checks.entries.some((entry) => entry.name === "journal.admitted.id" && entry.ok)

const report: Report = {
  ok,
  failure: scenarioError ?? (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`),
  guard: { confirmation: true, scenarios: [...scenarios] },
  artifact: {
    path: artifactPath,
    sha256: artifactHash,
    versionOutput: artifactVersion,
    version: WATCH64_ARTIFACT.version,
    channel: WATCH64_ARTIFACT.channel,
    databaseFilename: expectedDatabaseFilename(),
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
  sessions,
  checks: checks.entries,
  failed: failed.map((entry) => entry.name),
  coverage: {
    planned: claims.map((claim) => claim.name),
    verified,
    notCovered,
  },
  manifest: {
    versionHashChecked: true,
    runtimeVersionObserved,
    promptAdmission: journalAdmissionObserved ? "resume:false-only-observed" : "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
    productionPluginWhitelisted: false,
    controlOnlyMoveObserved,
  },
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
