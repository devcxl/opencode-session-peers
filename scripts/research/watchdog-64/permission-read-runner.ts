/**
 * W8 real isolated probe: recorded permission journal metadata on the .3
 * candidate host.
 *
 * It uses only the public session/permission HTTP API and the private research
 * plugin RPC. It does not start a model turn, prompt, generate, interrupt,
 * grant, correct or read credentials. The experiment verifies the recorded
 * open/close metadata only; it does not fix W6/W7, prove cross-process wake or
 * establish a clear/trusted recovery baseline.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog-64/permission-read-runner.ts
 */

import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readLiveService, MISSING } from "../../harness/isolation.ts"
import { prepareScratch, sleep, startInstance, type InstanceHandle } from "../../harness/instance.ts"
import { candidateLayout } from "../watchdog-61/candidate-layout.ts"
import { defaultScratchRoot, serviceJsonPath } from "../../harness/paths.ts"
import {
  WATCH64_ARTIFACT,
  confirmationIssue,
  hashFile,
  hashMatches,
  normalizeVersionOutput,
} from "./artifact.ts"
import { Checks } from "./checks.ts"
import { InstanceLedger, stopOrThrow } from "./cleanup.ts"
import { probeEnvironment, versionEnvironment } from "./environment.ts"
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
import {
  FROZEN_LIFECYCLE_SHA256,
  PERMISSION_READ_ARTIFACT,
  permissionHashMatches,
  permissionVersionIssue,
} from "./permission-read-artifact.ts"
import type { SafeEvent, SafeSnapshot } from "./permission-read-contract.ts"
import { decideLegacyScratchRemoval } from "./permission-read-cleanup.ts"
import { createPermissionReadRpc, type PermissionReadRpc } from "./permission-read-rpc.ts"
import {
  classifyPermissionReadExperiment,
  type W8ExperimentFacts,
  type W8Result,
} from "./permission-read-verdict.ts"

const PLUGIN_DIR = join(import.meta.dir, "permission-read-plugin")
const BOOT_TIMEOUT_MS = 30_000
const POLL_MS = 100
const EVENT_TIMEOUT_MS = 10_000
/** After the close event, keep draining until this quiet period with no new event. */
const FINAL_QUIET_MS = 300
/** Bound the final quiet window so a misbehaving stream cannot hang the runner. */
const FINAL_MAX_MS = 2_000
const PERMISSION_ACTION = "watchdog64.permission-read"
const ASK_RULE: PermissionRule = { action: PERMISSION_ACTION, resource: "*", effect: "ask" }

const confirmation = confirmationIssue(process.env)
if (confirmation !== undefined) {
  console.error(confirmation)
  process.exit(2)
}

const candidatePath = PERMISSION_READ_ARTIFACT.absolutePath
const candidateHashBefore = await hashFile(candidatePath)
if (!permissionHashMatches(candidateHashBefore)) {
  console.error(`permission artifact sha256 ${candidateHashBefore} does not match ${PERMISSION_READ_ARTIFACT.sha256}`)
  process.exit(2)
}
let candidateVersionOutput = ""
try {
  candidateVersionOutput = normalizeVersionOutput(
    execFileSync(candidatePath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
  )
} catch (error) {
  console.error(`permission artifact --version failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
const candidateVersionProblem = permissionVersionIssue(candidateVersionOutput)
if (candidateVersionProblem !== undefined) {
  console.error(candidateVersionProblem)
  process.exit(2)
}
const frozenHashBefore = await hashFile(WATCH64_ARTIFACT.absolutePath)
if (!hashMatches(frozenHashBefore)) {
  console.error(`frozen lifecycle artifact sha256 ${frozenHashBefore} does not match ${WATCH64_ARTIFACT.sha256}`)
  process.exit(2)
}
if (frozenHashBefore !== FROZEN_LIFECYCLE_SHA256) {
  console.error(`frozen lifecycle sha256 ${frozenHashBefore} is not the pinned W1–W7 value ${FROZEN_LIFECYCLE_SHA256}`)
  process.exit(2)
}

const checks = new Checks()
const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-permission-read-"))
const layout = candidateLayout(scratchRoot, "permission-read", PERMISSION_READ_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, {
  plugins: [
    {
      package: PLUGIN_DIR,
      options: { bufferLimit: 64, openTimeoutMs: 2_000, closeTimeoutMs: 2_000 },
    },
  ],
})
const baseEnvironment = probeEnvironment(process.env, layout.root, join(layout.root, "permission-read-probe.jsonl"))
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} is not an object`)
  return value as Record<string, unknown>
}
const string = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} is not a non-empty string`)
  return value
}

interface DrainResult {
  /** The complete accumulated stream since the snapshot, including this call. */
  readonly all: readonly SafeEvent[]
  readonly status: string
  readonly failure: unknown
  readonly closeConfirmed: boolean | null
}

interface QuietDrainResult {
  readonly all: readonly SafeEvent[]
  readonly status: string
  readonly failure: unknown
  readonly capped: boolean
  readonly quietMs: number
}

const TERMINAL_BAD_STATUS = new Set(["ended", "overflow", "error", "aborted", "timed-out"])

async function drainUntil(
  rpc: PermissionReadRpc,
  handleID: string,
  observed: SafeEvent[],
  match: (events: readonly SafeEvent[]) => boolean,
  timeoutMs: number,
): Promise<DrainResult> {
  const deadline = Date.now() + timeoutMs
  let status = "watching"
  let failure: unknown = null
  let closeConfirmed: boolean | null = null
  for (;;) {
    const drained = record(await rpc.call("drain", { handleID }), "drain")
    if (drained["ok"] !== true) throw new Error(`drain failed: ${String(drained["reason"] ?? "unknown")}`)
    if (Array.isArray(drained["events"])) observed.push(...(drained["events"] as SafeEvent[]))
    status = string(drained["status"], "drain.status")
    failure = drained["failure"] ?? null
    closeConfirmed =
      typeof drained["closeConfirmed"] === "boolean" ? drained["closeConfirmed"] : null
    if (match(observed)) return { all: observed, status, failure, closeConfirmed }
    if (TERMINAL_BAD_STATUS.has(status)) {
      return { all: observed, status, failure, closeConfirmed }
    }
    if (Date.now() >= deadline) return { all: observed, status: "timed-out", failure, closeConfirmed }
    await sleep(POLL_MS)
  }
}

/**
 * Drain until the stream has produced no new event for `quietMs`, or the
 * bounded window expires. Status `watching` is normal here: the handle is still
 * open and is closed immediately afterwards. Any other status is returned for
 * the caller to treat as red.
 */
async function drainQuietWindow(
  rpc: PermissionReadRpc,
  handleID: string,
  observed: SafeEvent[],
  quietMs: number,
  maxMs: number,
): Promise<QuietDrainResult> {
  const started = Date.now()
  const deadline = started + maxMs
  let lastEventAt = started
  let status = "watching"
  let failure: unknown = null
  for (;;) {
    const drained = record(await rpc.call("drain", { handleID }), "drain-final")
    if (drained["ok"] !== true) throw new Error(`final drain failed: ${String(drained["reason"] ?? "unknown")}`)
    if (Array.isArray(drained["events"])) {
      const batch = drained["events"] as SafeEvent[]
      if (batch.length > 0) {
        observed.push(...batch)
        lastEventAt = Date.now()
      }
    }
    status = string(drained["status"], "drain-final.status")
    failure = drained["failure"] ?? null
    if (status !== "watching") {
      return { all: observed, status, failure, capped: false, quietMs: Date.now() - lastEventAt }
    }
    if (Date.now() >= deadline) {
      return { all: observed, status, failure, capped: true, quietMs: Date.now() - lastEventAt }
    }
    if (Date.now() - lastEventAt >= quietMs) {
      return { all: observed, status, failure, capped: false, quietMs: Date.now() - lastEventAt }
    }
    await sleep(POLL_MS)
  }
}

function openEventOf(events: readonly SafeEvent[], ordinal: number, sessionID: string): SafeEvent | null {
  return (
    events.find(
      (event) =>
        event.kind === "journal" &&
        event.op === "open" &&
        event.ordinal === ordinal &&
        event.sessionID === sessionID,
    ) ?? null
  )
}

function closeEventOf(events: readonly SafeEvent[], ordinal: number, sessionID: string, waitKey: string): SafeEvent | null {
  return (
    events.find(
      (event) =>
        event.kind === "journal" &&
        event.op === "close" &&
        event.ordinal === ordinal &&
        event.sessionID === sessionID &&
        event.waitKey === waitKey,
    ) ?? null
  )
}

async function inspectJournal(
  databasePath: string,
  sessionID: string,
  action: string,
  resource: string,
  permissionID: string | null,
): Promise<Record<string, unknown>> {
  let database: Database | undefined
  try {
    database = new Database(databasePath, { readonly: true })
    database.run("PRAGMA busy_timeout = 1000")
    const tableNames = ["session_permission_journal", "session_permission_journal_head"]
    const found = database
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (?, ?) ORDER BY name`)
      .all(tableNames[0]!, tableNames[1]!) as Array<{ name: string }>
    const columns = (table: string): string[] => {
      const rows = database!
        .query(`PRAGMA table_info(${table})`)
        .all() as Array<{ name?: unknown }>
      return rows.map((row) => (typeof row.name === "string" ? row.name : "")).filter((name) => name.length > 0)
    }
    const journalColumns = columns("session_permission_journal")
    const headColumns = columns("session_permission_journal_head")
    const allowedJournal = ["session_id", "ordinal", "op", "wait_key", "owner", "time_created"]
    const allowedHead = ["session_id", "ordinal", "version", "time_created"]
    const rows = database
      .query(
        `SELECT session_id, ordinal, op, wait_key, owner, time_created
         FROM session_permission_journal WHERE session_id = ? ORDER BY ordinal`,
      )
      .all(sessionID) as Array<Record<string, unknown>>
    const serialized = JSON.stringify(rows)
    const table = found.some((entry) => entry.name === "session_permission_journal")
    const head = found.some((entry) => entry.name === "session_permission_journal_head")
    return {
      available: true,
      table,
      head,
      columns: journalColumns,
      headColumns,
      columnsAllowed:
        table &&
        head &&
        journalColumns.length === allowedJournal.length &&
        allowedJournal.every((name, index) => journalColumns[index] === name) &&
        headColumns.length === allowedHead.length &&
        allowedHead.every((name, index) => headColumns[index] === name),
      rows,
      rowCount: rows.length,
      noAction: !serialized.includes(action),
      noResource: !serialized.includes(resource),
      noPermissionID: permissionID === null || !serialized.includes(permissionID),
      ops: rows.map((row) => row["op"]),
      ordinals: rows.map((row) => row["ordinal"]),
      waitKeys: rows.map((row) => row["wait_key"]),
    }
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.name : "unavailable" }
  } finally {
    try {
      database?.close()
    } catch {
      // Journal inspection is evidence, not a host action.
    }
  }
}

let candidateInstance: InstanceHandle | undefined
let legacyInstance: InstanceHandle | undefined
let rpc: PermissionReadRpc | undefined
let api: HostApi | undefined
let sessionID: string | null = null
let permissionID: string | null = null
let handleID: string | null = null
let secondHandleID: string | null = null
let finalHandleID: string | null = null
let portAvailable = false
let helloFacts: Record<string, unknown> | null = null
let initialSnapshot: SafeSnapshot | null = null
let pendingSnapshot: SafeSnapshot | null = null
let finalSnapshot: SafeSnapshot | null = null
let openEvent: SafeEvent | null = null
let closeEvent: SafeEvent | null = null
let observedEvents: SafeEvent[] = []
let openDrainStatus: string | null = null
let closeDrainStatus: string | null = null
let finalDrainStatus: string | null = null
let finalDrainCapped = false
let finalDrainQuietMs = 0
let legacyStartAttempted = false
let legacyStopError: string | null = null
let streamBadStatus: W8ExperimentFacts["streamStatus"] | null = null
let streamStatus: W8ExperimentFacts["streamStatus"] = "timed-out"
let scenarioError: string | null = null
let blockedSetup = false
let result: W8Result | null = null
let journalFacts: Record<string, unknown> | null = null
let negativeLegacy: Record<string, unknown> | null = null
let handleLimit: Record<string, unknown> | null = null
let replyFacts: Record<string, unknown> | null = null

try {
  const password = `watch64-${randomUUID()}`
  candidateInstance = await startInstance({
    layout,
    password,
    opencodeBin: candidatePath,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    env: baseEnvironment,
  })
  ledger.add("candidate", candidateInstance)
  api = createHostApi(candidateInstance.url, password)
  rpc = createPermissionReadRpc(candidateInstance.url, password, layout.projectA)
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
      // The research plugin is still activating.
    }
    await sleep(POLL_MS)
  }
  if (hello === undefined) {
    blockedSetup = true
    throw new Error("the permission-read research plugin did not answer hello")
  }
  helloFacts = {
    ok: hello["ok"] ?? null,
    rpcID: hello["rpcID"] ?? null,
    contractVersion: hello["contractVersion"] ?? null,
    portAvailable: hello["portAvailable"] ?? null,
    limits: hello["limits"] ?? null,
  }
  checks.equal("hello.contractVersion", hello["contractVersion"], 1)
  checks.equal("hello.portAvailable", hello["portAvailable"], true)
  portAvailable = hello["portAvailable"] === true
  if (hello["portAvailable"] !== true) {
    blockedSetup = true
    throw new Error("the candidate reports observePermissions unavailable")
  }

  const session = await api.createSession({ directory: layout.projectA, title: "W8 permission-read" })
  sessionID = session.id
  checks.add("session.created", session.id.length > 0)

  const opened = record(await rpc.call("open", { sessionID: session.id }), "open")
  if (opened["ok"] !== true) {
    blockedSetup = true
    initialSnapshot = opened["snapshot"] as SafeSnapshot | null
    throw new Error(`initial open was blocked: ${String(opened["blocked"] ?? "unknown")}`)
  }
  handleID = string(opened["handleID"], "handleID")
  initialSnapshot = opened["snapshot"] as SafeSnapshot
  if (initialSnapshot.kind !== "available") {
    blockedSetup = true
    throw new Error(`initial snapshot is ${initialSnapshot.kind}`)
  }
  const initial = initialSnapshot
  checks.equal("initial.state", initial.permission.state, "unknown")
  checks.equal("initial.openRows", initial.permission.open.length, 0)
  checks.equal("initial.session", initial.sessionID, session.id)
  checks.equal("initial.directory", initial.directory, layout.projectA)
  checks.equal("initial.unrecordedWriters", initial.permission.coverage.unrecordedWriters, "unknown")
  checks.add("initial.cursor", initial.permission.cursor > 0, initial.permission.cursor)

  await api.setSessionPermissions(session.id, [ASK_RULE], layout.projectA)
  const created = await api.createPermission(
    session.id,
    { action: PERMISSION_ACTION, resources: [layout.projectA] },
    layout.projectA,
  )
  permissionID = created.id
  checks.equal("permission.effect", created.effect, "ask")
  if (created.effect !== "ask") throw new Error(`permission effect is ${created.effect}, not ask`)
  const pendingList = await api.listPermissions(session.id, layout.projectA)
  checks.add("permission.pending", pendingList.some((request) => request.id === created.id))

  const openDrain = await drainUntil(
    rpc,
    handleID,
    observedEvents,
    (events) => openEventOf(events, initial.permission.cursor, session.id) !== null,
    EVENT_TIMEOUT_MS,
  )
  openDrainStatus = openDrain.status
  if (openDrain.status !== "watching" && openDrain.status !== "closed") {
    streamBadStatus = openDrain.status as W8ExperimentFacts["streamStatus"]
    streamStatus = streamBadStatus
  }
  openEvent = openEventOf(observedEvents, initial.permission.cursor, session.id)
  checks.add("open.event", openEvent !== null, openEvent)
  if (openEvent === null) throw new Error("the real open journal event did not arrive")
  const open = openEvent

  const second = record(await rpc.call("open", { sessionID: session.id }), "open-pending")
  if (second["ok"] !== true) throw new Error(`second snapshot open was blocked: ${String(second["blocked"] ?? "unknown")}`)
  secondHandleID = string(second["handleID"], "secondHandleID")
  pendingSnapshot = second["snapshot"] as SafeSnapshot
  if (pendingSnapshot.kind === "available") {
    checks.equal("pending.state", pendingSnapshot.permission.state, "pending")
    checks.add(
      "pending.key",
      open.kind === "journal"
        ? pendingSnapshot.permission.open.some((item) => item.waitKey === open.waitKey)
        : false,
      { open: pendingSnapshot.permission.open, event: openEvent },
    )
    checks.add(
      "pending.cursor",
      open.kind === "journal" ? pendingSnapshot.permission.cursor === open.ordinal + 1 : false,
      pendingSnapshot.permission.cursor,
    )
  } else {
    checks.add("pending.state", false, pendingSnapshot)
  }

  const third = record(await rpc.call("open", { sessionID: session.id }), "open-limit")
  handleLimit = { blocked: third["blocked"] ?? null, ok: third["ok"] ?? null }
  checks.equal("handle.limit", third["ok"], false)
  checks.equal("handle.limitBlocked", third["blocked"], "too-many-handles")

  const secondClose = record(await rpc.call("close", { handleID: secondHandleID }), "close-second")
  checks.equal("second.closed", secondClose["closed"], true)
  checks.equal("second.closeConfirmed", secondClose["closeConfirmed"], true)
  secondHandleID = null

  await api.replyPermission(session.id, created.id, "reject", layout.projectA)
  const afterReply = await api.listPermissions(session.id, layout.projectA)
  replyFacts = { remaining: afterReply.length, replied: !afterReply.some((request) => request.id === created.id) }
  checks.equal("reply.cleared", replyFacts["replied"], true)

  if (open.kind === "journal") {
    const closeDrain = await drainUntil(
      rpc,
      handleID,
      observedEvents,
      (events) => closeEventOf(events, open.ordinal + 1, session.id, open.waitKey) !== null,
      EVENT_TIMEOUT_MS,
    )
    closeDrainStatus = closeDrain.status
    if (closeDrain.status !== "watching" && closeDrain.status !== "closed") {
      streamBadStatus = closeDrain.status as W8ExperimentFacts["streamStatus"]
      streamStatus = streamBadStatus
    }
    closeEvent = closeEventOf(observedEvents, open.ordinal + 1, session.id, open.waitKey)
  }
  checks.add("close.event", closeEvent !== null, closeEvent)
  if (closeEvent === null) throw new Error("the real close journal event did not arrive")

  // Last bounded drain before closing the handle: any event that arrived after
  // the close event is kept, not silently dropped. A non-watching status or a
  // window that kept producing events is red.
  const finalDrain = await drainQuietWindow(rpc, handleID, observedEvents, FINAL_QUIET_MS, FINAL_MAX_MS)
  finalDrainStatus = finalDrain.status
  finalDrainCapped = finalDrain.capped
  finalDrainQuietMs = finalDrain.quietMs
  checks.add("events.finalDrainStatus", finalDrain.status === "watching", finalDrain.status)
  checks.add("events.finalDrainQuiet", !finalDrain.capped, {
    capped: finalDrain.capped,
    quietMs: finalDrain.quietMs,
  })
  if (finalDrain.status !== "watching") {
    streamBadStatus = finalDrain.status as W8ExperimentFacts["streamStatus"]
    streamStatus = streamBadStatus
  }

  const final = record(await rpc.call("open", { sessionID: session.id }), "open-final")
  if (final["ok"] !== true) throw new Error(`final snapshot open was blocked: ${String(final["blocked"] ?? "unknown")}`)
  finalHandleID = string(final["handleID"], "finalHandleID")
  finalSnapshot = final["snapshot"] as SafeSnapshot
  if (finalSnapshot.kind === "available") {
    checks.equal("final.state", finalSnapshot.permission.state, "unknown")
    checks.equal("final.openRows", finalSnapshot.permission.open.length, 0)
    checks.add(
      "final.cursor",
      closeEvent !== null && closeEvent.kind === "journal"
        ? finalSnapshot.permission.cursor > closeEvent.ordinal
        : false,
    )
  } else {
    checks.add("final.state", false, finalSnapshot)
  }
  const finalClose = record(await rpc.call("close", { handleID: finalHandleID }), "close-final")
  checks.equal("final.closed", finalClose["closed"], true)
  finalHandleID = null

  const firstClose = record(await rpc.call("close", { handleID: handleID }), "close-first")
  checks.equal("first.closed", firstClose["closed"], true)
  checks.equal("first.closeConfirmed", firstClose["closeConfirmed"], true)
  // A stream end/error/overflow/timeout observed earlier must not be masked by
  // a later clean close of the already-terminated handle.
  streamStatus = streamBadStatus ?? (firstClose["closed"] === true ? "closed" : "timed-out")
  handleID = null

  const facts: W8ExperimentFacts = {
    portAvailable: true,
    requestedSessionID: session.id,
    locationDirectory: layout.projectA,
    initialSnapshot,
    pendingSnapshot,
    finalSnapshot,
    events: observedEvents,
    streamStatus,
    failure: null,
  }
  result = classifyPermissionReadExperiment(facts)
  checks.add("verdict", result.verdict === "verified-recorded-permission-metadata", {
    verdict: result.verdict,
    reason: result.reason,
  })
  checks.add("events.observedCount", observedEvents.length === 2, {
    count: observedEvents.length,
    kinds: observedEvents.map((event) => (event.kind === "journal" ? `${event.op}:${event.ordinal}` : event.kind)),
  })
  checks.equal("fold.verdict", result.fold?.verdict ?? null, "unknown")
  checks.equal("fold.issues", result.fold?.issues ?? null, [])
  checks.equal("fold.openKeys", result.fold?.openKeys ?? null, [])
  checks.equal(
    "fold.nextOrdinal",
    result.fold?.nextOrdinal ?? null,
    finalSnapshot !== null && finalSnapshot.kind === "available" ? finalSnapshot.permission.cursor : null,
  )
  checks.equal("recordedOnly", result.recordedOnly, true)
  checks.equal("claimsClear", result.claimsClear, false)

  await stopOrThrow(ledger, candidateInstance, "candidate")
  candidateInstance = undefined
} catch (error) {
  scenarioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  checks.add("scenario.completed", false, scenarioError)
} finally {
  if (rpc !== undefined) {
    for (const id of [finalHandleID, secondHandleID, handleID]) {
      if (id === null) continue
      try {
        await rpc.call("close", { handleID: id })
      } catch {
        // The plugin cleanup closes any remaining handle.
      }
    }
  }
  if (api !== undefined && sessionID !== null && permissionID !== null) {
    try {
      await api.replyPermission(sessionID, permissionID, "reject", layout.projectA)
    } catch {
      // The request may already be rejected; cleanup is not evidence.
    }
  }
  const finalCleanup = await ledger.stopUnconfirmed()
  candidateInstance = undefined
  legacyInstance = undefined
  if (!finalCleanup.confirmed) {
    scenarioError ??= "the W8 server did not stop"
    checks.add("isolation.cleanupConfirmed", false)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
}

// Journal table metadata is inspected after the server stops, using the actual
// scratch database and the actual W8 session/permission IDs.
if (sessionID !== null) {
  journalFacts = await inspectJournal(layout.database, sessionID, PERMISSION_ACTION, layout.projectA, permissionID)
  checks.add("journal.available", journalFacts["available"] === true, journalFacts)
  checks.equal("journal.table", journalFacts["table"], true)
  checks.equal("journal.head", journalFacts["head"], true)
  checks.equal("journal.columnsAllowed", journalFacts["columnsAllowed"], true)
  checks.equal("journal.rowCount", journalFacts["rowCount"], 2)
  checks.equal("journal.ops", journalFacts["ops"], ["open", "close"])
  checks.equal("journal.noAction", journalFacts["noAction"], true)
  checks.equal("journal.noResource", journalFacts["noResource"], true)
  checks.equal("journal.noPermissionID", journalFacts["noPermissionID"], true)
  checks.equal(
    "journal.ordinals",
    JSON.stringify(journalFacts["ordinals"]),
    JSON.stringify(closeEvent !== null && closeEvent.kind === "journal" && openEvent !== null && openEvent.kind === "journal"
      ? [openEvent.ordinal, closeEvent.ordinal]
      : [1, 2]),
  )
}

// Optional old-artifact negative: the frozen lifecycle .1 does not expose the
// API. If it cannot load, report blocked and do not downgrade the main result.
let legacyScratchRoot: string | null = null
let legacyScratchDecision: ReturnType<typeof decideLegacyScratchRemoval> | null = null
if (!blockedSetup) {
  try {
    legacyScratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-permission-read-legacy-"))
    const legacyLayout = candidateLayout(legacyScratchRoot, "permission-read-legacy", WATCH64_ARTIFACT.channel)
    mkdirSync(join(legacyLayout.root, "home"), { recursive: true, mode: 0o700 })
    mkdirSync(join(legacyLayout.root, "tmp"), { recursive: true, mode: 0o700 })
    prepareScratch(legacyLayout, { plugins: [{ package: PLUGIN_DIR, options: {} }] })
    const legacyPassword = `watch64-${randomUUID()}`
    legacyStartAttempted = true
    legacyInstance = await startInstance({
      layout: legacyLayout,
      password: legacyPassword,
      opencodeBin: WATCH64_ARTIFACT.absolutePath,
      bootTimeoutMs: BOOT_TIMEOUT_MS,
      env: probeEnvironment(process.env, legacyLayout.root, join(legacyLayout.root, "legacy-probe.jsonl")),
    })
    ledger.add("legacy", legacyInstance)
    const legacyApi = createHostApi(legacyInstance.url, legacyPassword)
    await legacyApi.loadLocation(legacyLayout.projectA)
    const legacyRpc = createPermissionReadRpc(legacyInstance.url, legacyPassword, legacyLayout.projectA)
    const legacyHello = record(await legacyRpc.call("hello", {}), "legacy.hello")
    const legacyOpen = record(await legacyRpc.call("open", { sessionID: "ses_w8_legacy" }), "legacy.open")
    negativeLegacy = {
      status:
        legacyHello["portAvailable"] === false && legacyOpen["blocked"] === "unsupported"
          ? "verified-unsupported"
          : "unexpected-capability",
      portAvailable: legacyHello["portAvailable"] ?? null,
      openBlocked: legacyOpen["blocked"] ?? null,
      artifact: { path: WATCH64_ARTIFACT.absolutePath, sha256: WATCH64_ARTIFACT.sha256, channel: WATCH64_ARTIFACT.channel },
    }
    checks.equal(
      "negative.legacyUnsupported",
      negativeLegacy["status"],
      "verified-unsupported",
    )
  } catch (error) {
    negativeLegacy = {
      status: "blocked",
      reason: error instanceof Error ? error.name : "unavailable",
    }
    checks.add("negative.legacyBlocked", true, negativeLegacy)
  } finally {
    if (legacyInstance !== undefined) {
      try {
        await stopOrThrow(ledger, legacyInstance, "legacy")
      } catch (error) {
        legacyStopError = error instanceof Error ? error.message : String(error)
      }
      legacyInstance = undefined
    }
  }
}

// Retry any unconfirmed stop before the report, so a failure is visible rather
// than hidden behind a stale ledger entry.
const finalCleanupRetry = await ledger.stopUnconfirmed()
checks.add("isolation.finalCleanup", finalCleanupRetry.confirmed, {
  unconfirmed: ledger.unconfirmed.map((entry) => entry.phase),
})

// The legacy scratch is evidence. Remove it only after both the process is gone
// and its port is closed, as observed after the final retry. An unconfirmed or
// unexpected run keeps the tree and reports why.
{
  const legacyRecord = ledger.records.find((entry) => entry.phase === "legacy")
  const legacyProcessStopped =
    legacyRecord === undefined ? !legacyStartAttempted : legacyRecord.last?.stopped === true
  const legacyPortClosed =
    legacyRecord === undefined ? !legacyStartAttempted : legacyRecord.last?.portClosed === true
  legacyScratchDecision = decideLegacyScratchRemoval({
    hasScratch: legacyScratchRoot !== null,
    unexpectedCapability: negativeLegacy?.["status"] === "unexpected-capability",
    processStopped: legacyProcessStopped,
    portClosed: legacyPortClosed,
  })
  // "Removed" is true only when the tree is gone (or there was none). Retaining
  // a tree for an unexpected capability is reported by the negative check, not
  // by passing this cleanup check.
  checks.add(
    "isolation.legacyScratchRemoved",
    legacyScratchDecision.remove || legacyScratchDecision.reason === "no-scratch",
    legacyScratchDecision,
  )
  if (!blockedSetup) {
    const legacyStopConfirmed =
      legacyRecord === undefined
        ? !legacyStartAttempted
        : legacyRecord.state === "stopped" &&
          legacyRecord.last?.stopped === true &&
          legacyRecord.last?.portClosed === true
    checks.add("negative.legacyStopped", legacyStopConfirmed, {
      attempts: legacyRecord?.attempts ?? 0,
      initialError: legacyStopError,
      last: legacyRecord?.last ?? null,
    })
  }
  if (legacyScratchDecision.remove && legacyScratchRoot !== null) {
    rmSync(legacyScratchRoot, { recursive: true, force: true })
    legacyScratchRoot = null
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
const candidateHashAfter = await hashFile(candidatePath)
const frozenHashAfter = await hashFile(WATCH64_ARTIFACT.absolutePath)
const candidateUnchanged = candidateHashAfter === candidateHashBefore
const frozenUnchanged = frozenHashAfter === frozenHashBefore
for (const server of serverRecords)
  checks.add(`isolation.stop.${server.phase}`, server.confirmed, server.observed)
checks.add("isolation.liveServiceUntouched", liveUntouched, {
  before: liveBefore.digest,
  after: liveAfter.digest,
})
checks.add("isolation.allServersStopped", ledger.unconfirmed.length === 0)
checks.add("artifact.candidateUnchanged", candidateUnchanged, {
  before: candidateHashBefore,
  after: candidateHashAfter,
})
checks.add("artifact.frozenUnchanged", frozenUnchanged && frozenHashAfter === FROZEN_LIFECYCLE_SHA256, {
  before: frozenHashBefore,
  after: frozenHashAfter,
})

const failed = checks.failed
const finalFacts: W8ExperimentFacts = {
  portAvailable,
  requestedSessionID: sessionID ?? "",
  locationDirectory: layout.projectA,
  initialSnapshot,
  pendingSnapshot,
  finalSnapshot,
  events: observedEvents,
  streamStatus,
  failure: blockedSetup ? null : scenarioError,
}
const finalResult = classifyPermissionReadExperiment(finalFacts)
const ok = failed.length === 0 && scenarioError === null && finalResult.green
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const reportPath = join(ensureScratchRoot(), `watch64-W8-permission-read-report.${randomUUID().slice(0, 6)}.json`)
const report = {
  ok,
  failure: scenarioError ?? (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`),
  verdict: finalResult.verdict,
  green: finalResult.green,
  blocked: finalResult.blocked,
  recordedOnly: finalResult.recordedOnly,
  claimsClear: finalResult.claimsClear,
  reason: finalResult.reason,
  guard: { confirmation: true, composition: "actual-host-private-rpc", model: "none" },
  artifact: {
    candidate: {
      path: candidatePath,
      sha256Before: candidateHashBefore,
      sha256After: candidateHashAfter,
      unchanged: candidateUnchanged,
      versionOutput: candidateVersionOutput,
      version: PERMISSION_READ_ARTIFACT.version,
      channel: PERMISSION_READ_ARTIFACT.channel,
    },
    frozen: {
      path: WATCH64_ARTIFACT.absolutePath,
      sha256Before: frozenHashBefore,
      sha256After: frozenHashAfter,
      unchanged: frozenUnchanged,
      sha256: WATCH64_ARTIFACT.sha256,
      channel: WATCH64_ARTIFACT.channel,
    },
  },
  isolation: {
    liveServiceDigestBefore: liveBefore.digest,
    liveServiceDigestAfter: liveAfter.digest,
    liveServiceUntouched: liveUntouched,
    serviceJsonState: liveBefore.digest === MISSING ? "missing" : "present",
    servers: serverRecords,
    legacyScratch: {
      decision: legacyScratchDecision,
      retainedPath: legacyScratchRoot,
    },
  },
  resources: {
    scratchRoot,
    database: layout.database,
    probeLog: join(layout.root, "permission-read-probe.jsonl"),
    serverLog: layout.serverLog,
    retained,
    legacyScratchRoot,
  },
  measured: {
    hello: helloFacts,
    sessionID,
    action: PERMISSION_ACTION,
    permissionID,
    initialSnapshot,
    openEvent,
    pendingSnapshot,
    closeEvent,
    finalSnapshot,
    handleLimit,
    reply: replyFacts,
    observationWindow: {
      fromCursor:
        initialSnapshot !== null && initialSnapshot.kind === "available"
          ? initialSnapshot.permission.cursor
          : null,
      openDrainStatus,
      closeDrainStatus,
      finalDrainStatus,
      finalDrainCapped,
      finalDrainQuietMs,
      finalDrainQuietBudgetMs: FINAL_QUIET_MS,
      finalDrainMaxMs: FINAL_MAX_MS,
      eventCount: observedEvents.length,
      closedStatus: streamStatus,
      note: "every event drained from the snapshot through the final quiet window before close; no claim after close or across processes",
    },
    events: observedEvents,
    fold: finalResult.fold,
    journal: journalFacts,
    negativeLegacy,
    streamStatus,
  },
  inferred: {
    capability: "recorded permission open/close metadata only",
    notFixed: "W6/W7 findings, cross-process wake order, whole-host clear and trusted recovery are not addressed",
    productionTuple: "the production-allowed location tuple is not tested; the .3 lifecycle candidate is separate",
  },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
    publicPermissionApi: true,
    recordedMetadataOnly: true,
    stubStarted: false,
    credentialsRead: false,
  },
  checks: checks.entries,
  failed: failed.map((entry) => entry.name),
  notCovered: [
    "cross-process wake ordering and freshness; snapshot re-reads are still required",
    "whole-host clear or trusted recovery; unknown is never clear",
    "W6/W7 permission-at-admission/evidence races are not fixed",
    "production entry or production-allowed location tuple",
    "real business messages/resources/actions in the journal (the table must not contain them)",
  ],
  scenarioError,
  reportPath,
}
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
console.log(JSON.stringify(report, null, 2))
if (!ok) process.exitCode = 1
if (!retained) rmSync(scratchRoot, { recursive: true, force: true })

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
