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
 *   WATCH64_PROBE_CONFIRM=1 bun scripts/research/watchdog-64/run-probe.ts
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

import { readLiveService, MISSING } from "../../harness/isolation.ts"
import {
  prepareScratch,
  startInstance,
  type InstanceHandle,
  type StopOutcome,
} from "../../harness/instance.ts"
import { candidateLayout } from "../watchdog-61/candidate-layout.ts"
import { defaultScratchRoot, projectConfigText, serviceJsonPath } from "../../harness/paths.ts"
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
import { probeEnvironment, scenariosFromValue } from "./environment.ts"
import { createHostApi } from "./host-api.ts"
import { readProbeLog } from "./probe-log.ts"
import { createProbeRpc } from "./rpc.ts"
import { runCoreScenarios } from "./scenarios-core.ts"
import { runJournalScenarios } from "./scenarios-journal.ts"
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
  covered: readonly string[]
  notCovered: readonly string[]
  modelPromptSent: false
  manifest: {
    versionHashChecked: true
    runtimeVersionObserved: boolean
    modelRequestPrepared: false
    externalModelEndpointUsed: false
    productionPluginWhitelisted: false
    inputFreeMoveWakeObserved: boolean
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
      execFileSync(artifactPath, ["--version"], { encoding: "utf8", timeout: 15_000 }),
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
// A disposable third placement. Its directory is removed after Session
// creation so the host takes the immediate move path instead of admitting a
// move item and waking a turn.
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
interface ServerRecord {
  phase: string
  pid: number
  port: number
  stopped: boolean
  portClosed: boolean
  observed: string
}
const servers: ServerRecord[] = []
let coreFacts: CoreFacts | undefined
let journalSentinel: string | undefined
let runtimeVersionObserved = false

const stopAndRecord = async (phase: string, handle: InstanceHandle | undefined): Promise<void> => {
  if (handle === undefined) return
  let stop: StopOutcome
  try {
    stop = await handle.stop()
  } catch (error) {
    stop = { stopped: false, portClosed: false, observed: error instanceof Error ? error.message : String(error) }
  }
  servers.push({ phase, pid: handle.pid, port: handle.port, ...stop })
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

  if (core) coreFacts = await runCoreScenarios(ctx)
  if (journal) journalSentinel = (await runJournalScenarios(ctx)).sentinel

  await stopAndRecord("phase-1", instance)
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
    await stopAndRecord("phase-2", instance)
    instance = undefined
  }
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  await stopAndRecord("unexpected", instance)
  instance = undefined
  try {
    sentinel?.close()
  } catch {
    // A read-only sentinel close failure must not hide the real report.
  }
}

const liveAfter = readLiveService(liveServicePath)
const liveUntouched = liveBefore.digest === liveAfter.digest
for (const server of servers)
  checks.add(`isolation.stop.${server.phase}`, server.stopped && server.portClosed, server.observed)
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
const covered = [
  "real ctx.session.observe through a project plugin inside the candidate artifact",
  "zero-prompt existing Session baseline: contract 1, boot and incarnation, read-only location",
  "execution idle baseline, empty forms, null retry, empty inbox",
  "snapshot inbox.cursor = event_sequence latest + 1; inbox.ordinal = journal head + 1",
  "coverage.inbox exact with the stock events.persist=false configuration",
  "journal tables exist with the metadata-only column allowlist (no payload column)",
  "session-missing fail-closed",
  "cross-location fail-closed while the same Session is available at its owning location",
  "execution started/succeeded transition events from the move wake; no eligible input and no model request",
  "move barrier plus journal moved row; prior rows remain",
  "delete barrier; the Session is missing afterwards; journal rows survive deletion",
  "close before iteration, idempotent close, abort after start, iterator return-after-first",
  "location eviction disposes the plugin; reload reports a new incarnation (baseline invalidated)",
  "process restart reports a new boot; a cold existing Session still baselines exactly",
  "the live service registry digest is unchanged",
]
if (journal) {
  covered.push(
    "real user admission with resume:false; enqueue, delivery-change and cancel journal rows ordered and metadata-exact",
    "no prompt/input text in observed journal events, journal rows or the probe log",
  )
}
const notCovered = [
  "form pending/clear: this probe has no public host entry that creates a form without a tool turn",
  "transitions caused by model work, retry facts and the deliver journal operation: require a real turn or provider failure",
  "permission asks: no public probe entry",
  "full session-peers plugin closed loop, #61/#63 integration and UI",
  "production whitelist, tuple support, live/default service and a stable release channel",
  "power-loss/exactly-once, GC/retention and multi-process concurrency",
  "an internal transition-subscriber count: the plugin context exposes no such counter, so close/abort/return leak-freedom is behavioural plus location-disposal evidence, not a counter",
  "aborting while initialization is blocked inside the host: only the public adapter's pre-aborted and post-start abort paths are observed",
]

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
    servers,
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
  covered,
  notCovered,
  modelPromptSent: false,
  manifest: {
    versionHashChecked: true,
    runtimeVersionObserved,
    modelRequestPrepared: false,
    externalModelEndpointUsed: false,
    productionPluginWhitelisted: false,
    inputFreeMoveWakeObserved: core,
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
