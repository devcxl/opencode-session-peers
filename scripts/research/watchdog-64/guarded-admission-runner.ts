/**
 * W9 real isolated probe: the `.4` research-only permission-wait guard seam.
 *
 * It uses only the actual private `context.experimental.permissionWaitGuard`
 * RPC and public session/permission/form/inbox HTTP routes. It never prompts,
 * generates, interrupts, steers, grants, corrects, starts a model or reads
 * credentials. It does not claim a whole-host clear or W6/W7 repair.
 *
 * Requires:
 *   TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
 *     bun scripts/research/watchdog-64/guarded-admission-runner.ts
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
import { confirmationIssue } from "./artifact.ts"
import { Checks } from "./checks.ts"
import { InstanceLedger, stopOrThrow } from "./cleanup.ts"
import { probeEnvironment, versionEnvironment } from "./environment.ts"
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
import {
  GUARDED_ADMISSION_ARTIFACT,
  GUARDED_ADMISSION_FROZEN,
  GUARDED_ADMISSION_PREVIOUS,
  hashFile,
  hashMatches,
  versionIssue,
} from "./guarded-admission-artifact.ts"
import {
  decodeAdmit,
  decodeBlocked,
  decodeCreated,
  decodeHello,
  decodePromote,
  decodeRead,
  type GuardCapability,
  type GuardedAdmit,
  type GuardedBlockedResponse,
  type GuardedHello,
  type GuardedPromote,
  type GuardedRead,
} from "./guarded-admission-contract.ts"
import { createGuardedAdmissionRpc, type GuardedAdmissionRpc } from "./guarded-admission-rpc.ts"
import {
  classifyGuardedAdmission,
  type GuardedDbFacts,
  type W9ExperimentFacts,
  type W9Result,
} from "./guarded-admission-verdict.ts"

const PLUGIN_DIR = join(import.meta.dir, "guarded-admission-plugin")
const BOOT_TIMEOUT_MS = 30_000
const POLL_MS = 100
const HELLO_TIMEOUT_MS = 15_000
const PERMISSION_ACTION = "watchdog64.guarded-admission"
const ASK_RULE: PermissionRule = { action: PERMISSION_ACTION, resource: "*", effect: "ask" }
const FIXED_TEXT = "W9 guarded admission probe message"
const FORM_TITLE = "W9 form wait"

const confirmation = confirmationIssue(process.env)
if (confirmation !== undefined) {
  console.error(confirmation)
  process.exit(2)
}

async function artifactPreflight(path: string, sha256: string, label: string): Promise<string> {
  const actual = await hashFile(path)
  if (!hashMatches(actual, sha256)) {
    console.error(`${label} sha256 ${actual} does not match ${sha256}`)
    process.exit(2)
  }
  return actual
}

const candidateHashBefore = await artifactPreflight(
  GUARDED_ADMISSION_ARTIFACT.absolutePath,
  GUARDED_ADMISSION_ARTIFACT.sha256,
  "W9 .4 candidate",
)
const previousHashBefore = await artifactPreflight(
  GUARDED_ADMISSION_PREVIOUS.absolutePath,
  GUARDED_ADMISSION_PREVIOUS.sha256,
  "W9 .3 previous",
)
const frozenHashBefore = await artifactPreflight(
  GUARDED_ADMISSION_FROZEN.absolutePath,
  GUARDED_ADMISSION_FROZEN.sha256,
  "W9 frozen lifecycle",
)

let candidateVersionOutput = ""
let previousVersionOutput = ""
try {
  candidateVersionOutput = normalizeVersion(
    execFileSync(GUARDED_ADMISSION_ARTIFACT.absolutePath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
  )
  previousVersionOutput = normalizeVersion(
    execFileSync(GUARDED_ADMISSION_PREVIOUS.absolutePath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: versionEnvironment(process.env),
    }),
  )
} catch (error) {
  console.error(`artifact --version failed: ${error instanceof Error ? error.name : "unknown"}`)
  process.exit(2)
}
const candidateVersionProblem = versionIssue(candidateVersionOutput, GUARDED_ADMISSION_ARTIFACT.versionOutput)
if (candidateVersionProblem !== undefined) {
  console.error(candidateVersionProblem)
  process.exit(2)
}
const previousVersionProblem = versionIssue(previousVersionOutput, GUARDED_ADMISSION_PREVIOUS.versionOutput)
if (previousVersionProblem !== undefined) {
  console.error(previousVersionProblem)
  process.exit(2)
}

const checks = new Checks()
const scratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-guarded-admission-"))
const layout = candidateLayout(scratchRoot, "guarded-admission", GUARDED_ADMISSION_ARTIFACT.channel)
mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(layout, { plugins: [{ package: PLUGIN_DIR, options: {} }] })
const baseEnvironment = probeEnvironment(process.env, layout.root, join(layout.root, "guarded-admission-probe.jsonl"))
const liveServicePath = serviceJsonPath()
const liveBefore = readLiveService(liveServicePath)
const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

const previousScratchRoot = mkdtempSync(join(ensureScratchRoot(), "watchdog-64-guarded-admission-previous-"))
const previousLayout = candidateLayout(
  previousScratchRoot,
  "guarded-admission-previous",
  GUARDED_ADMISSION_PREVIOUS.channel,
)
mkdirSync(join(previousLayout.root, "home"), { recursive: true, mode: 0o700 })
mkdirSync(join(previousLayout.root, "tmp"), { recursive: true, mode: 0o700 })
prepareScratch(previousLayout, { plugins: [{ package: PLUGIN_DIR, options: {} }] })

function normalizeVersion(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  )
}

function expectedCapability(): GuardCapability {
  return {
    version: 1,
    scope: "permission-only",
    assumption: "participating-writers-assumption",
    productionEligible: false,
    researchOnly: true,
  }
}

function sameCapability(capability: GuardCapability | null): boolean {
  return JSON.stringify(capability) === JSON.stringify(expectedCapability())
}

async function waitHello(rpc: GuardedAdmissionRpc): Promise<GuardedHello | null> {
  const deadline = Date.now() + HELLO_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const decoded = decodeHello(await rpc.call("hello", {}))
      if (decoded !== null) return decoded
    } catch {
      // The plugin is still activating.
    }
    await sleep(POLL_MS)
  }
  return null
}

async function callRead(rpc: GuardedAdmissionRpc, sessionID: string): Promise<GuardedRead> {
  const decoded = decodeRead(await rpc.call("read", { sessionID }))
  if (decoded === null) throw new Error("read contract-mismatch")
  return decoded
}

async function callAdmit(rpc: GuardedAdmissionRpc, sessionID: string, text?: string): Promise<GuardedAdmit> {
  const decoded = decodeAdmit(await rpc.call("admit", text === undefined ? { sessionID } : { sessionID, text }))
  if (decoded === null) throw new Error("admit contract-mismatch")
  return decoded
}

async function callPromote(rpc: GuardedAdmissionRpc, sessionID: string): Promise<GuardedPromote> {
  const decoded = decodePromote(await rpc.call("promote", { sessionID }))
  if (decoded === null) throw new Error("promote contract-mismatch")
  return decoded
}

function inspectDb(
  databasePath: string,
  input: {
    readonly researchSessionID: string
    readonly foreignSessionID: string
    readonly inboxID: string
  },
): GuardedDbFacts {
  let database: Database | undefined
  try {
    database = new Database(databasePath, { readonly: true })
    database.run("PRAGMA busy_timeout = 1000")
    const count = (sql: string, ...params: string[]): number => {
      const row = database!.query(sql).get(...params) as { n?: unknown } | undefined
      return typeof row?.n === "number" && Number.isSafeInteger(row.n) && row.n >= 0 ? row.n : 0
    }
    const guard = database
      .query("SELECT permission_open_count FROM session_wait_guard WHERE session_id = ?")
      .get(input.researchSessionID) as { permission_open_count?: unknown } | undefined
    return {
      messageIDCount: count(
        "SELECT COUNT(*) AS n FROM session_message WHERE id = ? AND session_id = ?",
        input.inboxID,
        input.researchSessionID,
      ),
      textCount: count(
        "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND instr(data, ?) > 0",
        input.researchSessionID,
        FIXED_TEXT,
      ),
      inboxRows: count("SELECT COUNT(*) AS n FROM session_inbox WHERE id = ?", input.inboxID),
      markerRows: count("SELECT COUNT(*) AS n FROM session_inbox_guard WHERE inbox_id = ?", input.inboxID),
      guardRow: count("SELECT COUNT(*) AS n FROM session_wait_guard WHERE session_id = ?", input.researchSessionID) > 0,
      guardPermissionOpenCount:
        typeof guard?.permission_open_count === "number" &&
        Number.isSafeInteger(guard.permission_open_count) &&
        guard.permission_open_count >= 0
          ? guard.permission_open_count
          : null,
      foreignGuardRow: count("SELECT COUNT(*) AS n FROM session_wait_guard WHERE session_id = ?", input.foreignSessionID) > 0,
      permissionOpenRows: count(
        `SELECT COUNT(*) AS n FROM session_permission_journal AS o
         WHERE o.session_id = ? AND o.op = 'open'
           AND NOT EXISTS (
             SELECT 1 FROM session_permission_journal AS c
             WHERE c.session_id = o.session_id AND c.wait_key = o.wait_key AND c.op = 'close'
           )`,
        input.researchSessionID,
      ),
    }
  } finally {
    try {
      database?.close()
    } catch {
      // DB inspection is evidence, not a host action.
    }
  }
}

let candidateInstance: InstanceHandle | undefined
let previousInstance: InstanceHandle | undefined
let candidateRpc: GuardedAdmissionRpc | undefined
let previousRpc: GuardedAdmissionRpc | undefined
let candidateApi: HostApi | undefined
let candidateStopped = false
let candidatePortClosed = false
let previousStopped = false
let previousPortClosed = false
let previousStarted = false
let phase: "candidate" | "previous" = "candidate"
let candidateScratchConfirmed = false
let previousScratchConfirmed = false
let scenarioError: string | null = null
let previousFailure: string | null = null
let result: W9Result | null = null

let seamAvailable = false
let capability: GuardCapability | null = null
let researchSessionID: string | null = null
let publicDirectory: string | null = null
let initialRead: GuardedRead | null = null
let foreignSessionID: string | null = null
let foreignRead: GuardedRead | null = null
let foreignAdmit: GuardedAdmit | null = null
let foreignGuardRow: boolean | null = null
let pendingOneListed = false
let pendingOneAdmit: GuardedAdmit | null = null
let pendingOneRead: GuardedRead | null = null
let pendingOneRejected = false
let afterRejectOneRead: GuardedRead | null = null
let admissionResult: GuardedAdmit | null = null
let admissionRead: GuardedRead | null = null
let admissionInbox: number | null = null
let pendingTwoListed = false
let pendingTwoPromote: GuardedPromote | null = null
let pendingTwoRead: GuardedRead | null = null
let pendingTwoInbox: number | null = null
let pendingTwoDb: GuardedDbFacts | null = null
let pendingTwoRejected = false
let deliveryResult: GuardedPromote | null = null
let deliveryRead: GuardedRead | null = null
let deliveryInbox: number | null = null
let finalDb: GuardedDbFacts | null = null
let formSessionID: string | null = null
let formPending = false
let formListed = false
let formRead: GuardedRead | null = null
let previousHello: GuardedHello | null = null
let previousCreate: GuardedBlockedResponse | null = null
let previousRead: GuardedBlockedResponse | null = null

try {
  const password = `watch64-${randomUUID()}`
  candidateInstance = await startInstance({
    layout,
    password,
    opencodeBin: GUARDED_ADMISSION_ARTIFACT.absolutePath,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    env: baseEnvironment,
  })
  ledger.add("candidate", candidateInstance)
  candidateApi = createHostApi(candidateInstance.url, password)
  candidateRpc = createGuardedAdmissionRpc(candidateInstance.url, password, layout.projectA)
  await candidateApi.loadLocation(layout.projectA)

  const hello = await waitHello(candidateRpc)
  checks.add("hello.available", hello !== null, hello)
  if (hello === null) {
    scenarioError = "the W9 research plugin did not answer hello"
    throw new Error(scenarioError)
  }
  seamAvailable = hello.seamAvailable
  capability = hello.capability
  checks.add("hello.seamAvailable", seamAvailable, hello.seamAvailable)
  checks.add("hello.capability", sameCapability(capability), capability)
  if (!seamAvailable || !sameCapability(capability)) {
    scenarioError = "the .4 candidate did not expose the exact research-only guard capability"
    throw new Error(scenarioError)
  }

  const created = decodeCreated(await candidateRpc.call("create", {}))
  if (created === null) throw new Error("create contract-mismatch")
  checks.add("create.status", created.status === "created", created.status)
  checks.add("create.capability", sameCapability(created.capability), created.capability)
  researchSessionID = created.sessionID
  if (created.status !== "created" || researchSessionID === null) {
    scenarioError = "the guard did not create a research session"
    throw new Error(scenarioError)
  }
  const researchSession = await candidateApi.getSession(researchSessionID)
  publicDirectory = researchSession.directory
  checks.add("session.location", publicDirectory === layout.projectA, publicDirectory)

  initialRead = await callRead(candidateRpc, researchSessionID)
  checks.add(
    "initial.read",
    initialRead.status === "ok" &&
      initialRead.guard === "valid" &&
      initialRead.guardVersion === 1 &&
      initialRead.permission === "none" &&
      initialRead.inboxPending === 0 &&
      initialRead.markers === 0 &&
      initialRead.permissionOpenCount === 0,
    initialRead,
  )

  const foreign = await candidateApi.createSession({ directory: layout.projectA, title: "W9 public foreign" })
  foreignSessionID = foreign.id
  foreignRead = await callRead(candidateRpc, foreignSessionID)
  foreignAdmit = await callAdmit(candidateRpc, foreignSessionID, FIXED_TEXT)
  checks.add(
    "foreign.read",
    foreignRead.status === "unknown" &&
      foreignRead.guard === "missing" &&
      foreignRead.permission === "unsupported" &&
      foreignRead.reason === "not-research-session",
    foreignRead,
  )
  checks.add(
    "foreign.admit",
    foreignAdmit.status === "unknown" && foreignAdmit.reason === "not-research-session",
    foreignAdmit,
  )

  await candidateApi.setSessionPermissions(researchSessionID, [ASK_RULE], layout.projectA)
  const permissionOne = await candidateApi.createPermission(
    researchSessionID,
    { action: PERMISSION_ACTION, resources: [layout.projectA] },
    layout.projectA,
  )
  const listOne = await candidateApi.listPermissions(researchSessionID, layout.projectA)
  pendingOneListed = listOne.some((item) => item.id === permissionOne.id)
  checks.add("pendingOne.listed", pendingOneListed && permissionOne.effect === "ask", {
    effect: permissionOne.effect,
    listed: pendingOneListed,
  })
  pendingOneRead = await callRead(candidateRpc, researchSessionID)
  pendingOneAdmit = await callAdmit(candidateRpc, researchSessionID, FIXED_TEXT)
  checks.add(
    "pendingOne.read",
    pendingOneRead.status === "ok" &&
      pendingOneRead.permission === "pending" &&
      pendingOneRead.inboxPending === 0 &&
      pendingOneRead.markers === 0,
    pendingOneRead,
  )
  checks.add(
    "pendingOne.admit",
    pendingOneAdmit.status === "blocked" && pendingOneAdmit.reason === "permission-pending",
    pendingOneAdmit,
  )
  await candidateApi.replyPermission(researchSessionID, permissionOne.id, "reject", layout.projectA)
  const listAfterOne = await candidateApi.listPermissions(researchSessionID, layout.projectA)
  pendingOneRejected = !listAfterOne.some((item) => item.id === permissionOne.id)
  afterRejectOneRead = await callRead(candidateRpc, researchSessionID)
  checks.add("pendingOne.rejected", pendingOneRejected, listAfterOne.length)
  checks.add(
    "pendingOne.afterReject",
    afterRejectOneRead.status === "ok" &&
      afterRejectOneRead.permission === "none" &&
      afterRejectOneRead.inboxPending === 0 &&
      afterRejectOneRead.markers === 0,
    afterRejectOneRead,
  )

  admissionResult = await callAdmit(candidateRpc, researchSessionID, FIXED_TEXT)
  admissionRead = await callRead(candidateRpc, researchSessionID)
  admissionInbox = (await candidateApi.inbox(researchSessionID)).length
  checks.add(
    "admission.result",
    admissionResult.status === "admitted" && admissionResult.inboxID !== undefined,
    admissionResult,
  )
  checks.add(
    "admission.read",
    admissionRead.status === "ok" &&
      admissionRead.permission === "none" &&
      admissionRead.inboxPending === 1 &&
      admissionRead.markers === 1,
    admissionRead,
  )
  checks.add("admission.publicInbox", admissionInbox === 1, admissionInbox)
  if (admissionResult.status !== "admitted" || admissionResult.inboxID === undefined) {
    scenarioError = "the guarded admission did not return a unique inboxID"
    throw new Error(scenarioError)
  }
  const inboxID = admissionResult.inboxID

  const permissionTwo = await candidateApi.createPermission(
    researchSessionID,
    { action: PERMISSION_ACTION, resources: [layout.projectA] },
    layout.projectA,
  )
  const listTwo = await candidateApi.listPermissions(researchSessionID, layout.projectA)
  pendingTwoListed = listTwo.some((item) => item.id === permissionTwo.id)
  pendingTwoPromote = await callPromote(candidateRpc, researchSessionID)
  pendingTwoRead = await callRead(candidateRpc, researchSessionID)
  pendingTwoInbox = (await candidateApi.inbox(researchSessionID)).length
  pendingTwoDb = inspectDb(layout.database, {
    researchSessionID,
    foreignSessionID: foreignSessionID!,
    inboxID,
  })
  checks.add("pendingTwo.listed", pendingTwoListed && permissionTwo.effect === "ask", {
    effect: permissionTwo.effect,
    listed: pendingTwoListed,
  })
  checks.add(
    "pendingTwo.promote",
    pendingTwoPromote.status === "blocked" && pendingTwoPromote.reason === "delivery-blocked",
    pendingTwoPromote,
  )
  checks.add(
    "pendingTwo.read",
    pendingTwoRead.status === "ok" &&
      pendingTwoRead.permission === "pending" &&
      pendingTwoRead.inboxPending === 1 &&
      pendingTwoRead.markers === 1,
    pendingTwoRead,
  )
  checks.add("pendingTwo.publicInbox", pendingTwoInbox === 1, pendingTwoInbox)
  checks.add(
    "pendingTwo.db",
    pendingTwoDb.messageIDCount === 0 && pendingTwoDb.textCount === 0 && pendingTwoDb.inboxRows === 1 && pendingTwoDb.markerRows === 1,
    pendingTwoDb,
  )
  await candidateApi.replyPermission(researchSessionID, permissionTwo.id, "reject", layout.projectA)
  const listAfterTwo = await candidateApi.listPermissions(researchSessionID, layout.projectA)
  pendingTwoRejected = !listAfterTwo.some((item) => item.id === permissionTwo.id)
  checks.add("pendingTwo.rejected", pendingTwoRejected, listAfterTwo.length)

  deliveryResult = await callPromote(candidateRpc, researchSessionID)
  deliveryRead = await callRead(candidateRpc, researchSessionID)
  deliveryInbox = (await candidateApi.inbox(researchSessionID)).length
  checks.add(
    "delivery.result",
    deliveryResult.status === "delivered" && deliveryResult.promoted === 1,
    deliveryResult,
  )
  checks.add(
    "delivery.read",
    deliveryRead.status === "ok" &&
      deliveryRead.permission === "none" &&
      deliveryRead.inboxPending === 0 &&
      deliveryRead.markers === 0,
    deliveryRead,
  )
  checks.add("delivery.publicInbox", deliveryInbox === 0, deliveryInbox)

  const formCreated = decodeCreated(await candidateRpc.call("create", {}))
  if (formCreated === null || formCreated.status !== "created" || formCreated.sessionID === null) {
    throw new Error("the guard did not create the form research session")
  }
  formSessionID = formCreated.sessionID
  const formSession = await candidateApi.getSession(formSessionID)
  checks.add("form.location", formSession.directory === layout.projectA, formSession.directory)
  const form = await candidateApi.createForm(
    formSessionID,
    {
      title: FORM_TITLE,
      fields: [{ key: "note", type: "string", title: "Note", required: true }],
    },
    layout.projectA,
  )
  const forms = await candidateApi.listForms(formSessionID, layout.projectA)
  formListed = forms.some((item) => item.id === form.id)
  formPending = formListed
  formRead = await callRead(candidateRpc, formSessionID)
  checks.add("form.pending", formPending, { formID: form.id, listed: formListed })
  checks.add(
    "form.read",
    formRead.status === "ok" &&
      formRead.guard === "valid" &&
      formRead.permission === "none" &&
      formRead.inboxPending === 0 &&
      formRead.markers === 0,
    formRead,
  )

  if (candidateInstance !== undefined) {
    await stopOrThrow(ledger, candidateInstance, "candidate")
    const recordStop = ledger.records.find((entry) => entry.phase === "candidate")
    candidateStopped = recordStop?.state === "stopped"
    candidatePortClosed = recordStop?.last?.portClosed === true
    checks.add("isolation.candidateStopped", candidateStopped && candidatePortClosed, recordStop?.last?.observed ?? "not stopped")
    candidateScratchConfirmed = candidateStopped && candidatePortClosed
    candidateInstance = undefined
  }
  finalDb = inspectDb(layout.database, {
    researchSessionID: researchSessionID!,
    foreignSessionID: foreignSessionID!,
    inboxID,
  })
  foreignGuardRow = finalDb.foreignGuardRow
  checks.add(
    "final.db",
    finalDb.messageIDCount === 1 &&
      finalDb.textCount === 1 &&
      finalDb.inboxRows === 0 &&
      finalDb.markerRows === 0 &&
      finalDb.guardRow &&
      finalDb.guardPermissionOpenCount === 0 &&
      !finalDb.foreignGuardRow &&
      finalDb.permissionOpenRows === 0,
    finalDb,
  )

  const previousPassword = `watch64-${randomUUID()}`
  phase = "previous"
  previousInstance = await startInstance({
    layout: previousLayout,
    password: previousPassword,
    opencodeBin: GUARDED_ADMISSION_PREVIOUS.absolutePath,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    env: probeEnvironment(process.env, previousLayout.root, join(previousLayout.root, "guarded-admission-previous-probe.jsonl")),
  })
  previousStarted = true
  ledger.add("previous", previousInstance)
  const previousApi = createHostApi(previousInstance.url, previousPassword)
  previousRpc = createGuardedAdmissionRpc(previousInstance.url, previousPassword, previousLayout.projectA)
  await previousApi.loadLocation(previousLayout.projectA)
  previousHello = await waitHello(previousRpc)
  if (previousHello === null) {
    previousFailure = "the .3 negative plugin did not answer hello"
    throw new Error(previousFailure)
  }
  const previousCreateRaw = decodeBlocked(await previousRpc.call("create", {}))
  const previousReadRaw = decodeBlocked(await previousRpc.call("read", { sessionID: "ses_previous_negative" }))
  previousCreate = previousCreateRaw
  previousRead = previousReadRaw
  checks.add("previous.seamAvailable", previousHello.seamAvailable === false, previousHello.seamAvailable)
  checks.add("previous.capability", previousHello.capability === null, previousHello.capability)
  checks.add("previous.create", previousCreate?.blocked === "unsupported", previousCreate)
  checks.add("previous.read", previousRead?.blocked === "unsupported", previousRead)
  await stopOrThrow(ledger, previousInstance, "previous")
  const previousStop = ledger.records.find((entry) => entry.phase === "previous")
  previousStopped = previousStop?.state === "stopped"
  previousPortClosed = previousStop?.last?.portClosed === true
  checks.add("isolation.previousStopped", previousStopped && previousPortClosed, previousStop?.last?.observed ?? "not stopped")
  previousScratchConfirmed = previousStopped && previousPortClosed
  previousInstance = undefined
} catch (error) {
  const failureName = error instanceof Error ? error.name : "unknown"
  if (phase === "previous") previousFailure = previousFailure ?? failureName
  else scenarioError = failureName
  checks.add("scenario.completed", false, failureName)
} finally {
  if (previousRpc !== undefined && previousInstance === undefined) {
    // The previous handle is stopped; no extra RPC call is needed.
  }
  const cleanup = await ledger.stopUnconfirmed()
  const candidateRecord = ledger.records.find((entry) => entry.phase === "candidate")
  const previousRecord = ledger.records.find((entry) => entry.phase === "previous")
  if (candidateRecord !== undefined) {
    candidateStopped = candidateRecord.state === "stopped"
    candidatePortClosed = candidateRecord.last?.portClosed === true
  }
  if (previousRecord !== undefined) {
    previousStopped = previousRecord.state === "stopped"
    previousPortClosed = previousRecord.last?.portClosed === true
  }
  candidateInstance = undefined
  previousInstance = undefined
  checks.add("isolation.finalCleanup", cleanup.confirmed, {
    unconfirmed: ledger.unconfirmed.map((entry) => entry.phase),
  })
  if (!cleanup.confirmed) {
    scenarioError ??= "a W9 server did not stop"
    checks.add("isolation.cleanupConfirmed", false)
  } else {
    checks.add("isolation.cleanupConfirmed", true)
  }
}

const liveAfter = readLiveService(liveServicePath)
const liveUntouched = liveBefore.digest === liveAfter.digest
const candidateHashAfter = await hashFile(GUARDED_ADMISSION_ARTIFACT.absolutePath)
const previousHashAfter = await hashFile(GUARDED_ADMISSION_PREVIOUS.absolutePath)
const frozenHashAfter = await hashFile(GUARDED_ADMISSION_FROZEN.absolutePath)
const candidateUnchanged = candidateHashAfter === candidateHashBefore
const previousUnchanged = previousHashAfter === previousHashBefore
const frozenUnchanged = frozenHashAfter === frozenHashBefore

for (const entry of ledger.records) {
  checks.add(`isolation.stop.${entry.phase}`, entry.state === "stopped", entry.last?.observed ?? "not stopped")
}
checks.add("isolation.liveServiceUntouched", liveUntouched, {
  before: liveBefore.digest,
  after: liveAfter.digest,
})
checks.add("artifact.candidateUnchanged", candidateUnchanged, {
  before: candidateHashBefore,
  after: candidateHashAfter,
})
checks.add("artifact.previousUnchanged", previousUnchanged, {
  before: previousHashBefore,
  after: previousHashAfter,
})
checks.add("artifact.frozenUnchanged", frozenUnchanged, {
  before: frozenHashBefore,
  after: frozenHashAfter,
})

const facts: W9ExperimentFacts = {
  seamAvailable,
  capability,
  expectedDirectory: layout.projectA,
  researchSessionID,
  publicDirectory,
  initialRead,
  foreign: {
    sessionID: foreignSessionID,
    read: foreignRead,
    admit: foreignAdmit,
    guardRow: foreignGuardRow,
  },
  pendingOne: {
    listed: pendingOneListed,
    admit: pendingOneAdmit,
    read: pendingOneRead,
    rejected: pendingOneRejected,
    afterReject: afterRejectOneRead,
  },
  admission: {
    result: admissionResult,
    read: admissionRead,
    publicInbox: admissionInbox,
  },
  pendingTwo: {
    listed: pendingTwoListed,
    promote: pendingTwoPromote,
    read: pendingTwoRead,
    publicInbox: pendingTwoInbox,
    messageIDCount: pendingTwoDb?.messageIDCount ?? null,
    markerRows: pendingTwoDb?.markerRows ?? null,
    rejected: pendingTwoRejected,
  },
  delivery: {
    result: deliveryResult,
    read: deliveryRead,
    publicInbox: deliveryInbox,
    db: finalDb,
  },
  form: {
    sessionID: formSessionID,
    pending: formPending,
    listed: formListed,
    read: formRead,
  },
  previous: {
    started: previousStarted,
    failure: previousFailure,
    hello: previousHello,
    create: previousCreate,
    read: previousRead,
  },
  cleanup: {
    candidateStopped,
    candidatePortClosed,
    previousStopped,
    previousPortClosed,
    liveUntouched,
    artifactsUnchanged: candidateUnchanged && previousUnchanged && frozenUnchanged,
  },
  failure: scenarioError,
}

result = classifyGuardedAdmission(facts)
checks.add("verdict", result.verdict === "verified-participating-permission-guard", {
  verdict: result.verdict,
  reason: result.reason,
})
checks.equal("productionEligible", result.productionEligible, false)
checks.equal("claimsWholeHostClear", result.claimsWholeHostClear, false)
checks.equal("participatingScope", result.participatingScope, "permission-only")
checks.equal("formWaitCoverage", result.formWaitCoverage, "observed-uncovered")

const failed = checks.failed
const ok = failed.length === 0 && scenarioError === null && result.green
const keepScratch = process.env["WATCH64_KEEP_SCRATCH"] === "1"
const retained = keepScratch || !ok
const reportPath = join(ensureScratchRoot(), `watch64-W9-guarded-admission-report.${randomUUID().slice(0, 6)}.json`)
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
const report = {
  ok,
  failure: scenarioError ?? previousFailure ?? (failed.length === 0 ? null : `failed checks: ${failed.map((entry) => entry.name).join(", ")}`),
  verdict: result.verdict,
  green: result.green,
  blocked: result.blocked,
  productionEligible: result.productionEligible,
  claimsWholeHostClear: result.claimsWholeHostClear,
  participatingScope: result.participatingScope,
  formWaitCoverage: result.formWaitCoverage,
  reason: result.reason,
  guard: { confirmation: true, composition: "actual-host-private-rpc", model: "none" },
  artifact: {
    candidate: {
      path: GUARDED_ADMISSION_ARTIFACT.absolutePath,
      sha256Before: candidateHashBefore,
      sha256After: candidateHashAfter,
      unchanged: candidateUnchanged,
      versionOutput: candidateVersionOutput,
      version: GUARDED_ADMISSION_ARTIFACT.version,
      channel: GUARDED_ADMISSION_ARTIFACT.channel,
    },
    previous: {
      path: GUARDED_ADMISSION_PREVIOUS.absolutePath,
      sha256Before: previousHashBefore,
      sha256After: previousHashAfter,
      unchanged: previousUnchanged,
      versionOutput: previousVersionOutput,
      version: GUARDED_ADMISSION_PREVIOUS.version,
      channel: GUARDED_ADMISSION_PREVIOUS.channel,
    },
    frozen: {
      path: GUARDED_ADMISSION_FROZEN.absolutePath,
      sha256Before: frozenHashBefore,
      sha256After: frozenHashAfter,
      unchanged: frozenUnchanged,
      sha256: GUARDED_ADMISSION_FROZEN.sha256,
    },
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
    serverLog: layout.serverLog,
    previousScratchRoot,
    previousDatabase: previousLayout.database,
    previousServerLog: previousLayout.serverLog,
    retained,
    candidateScratchConfirmed,
    previousScratchConfirmed,
  },
  measured: {
    hello: { seamAvailable, capability },
    researchSessionID,
    publicDirectory,
    initialRead,
    foreign: { sessionID: foreignSessionID, read: foreignRead, admit: foreignAdmit, guardRow: foreignGuardRow },
    pendingOne: {
      listed: pendingOneListed,
      admit: pendingOneAdmit,
      read: pendingOneRead,
      rejected: pendingOneRejected,
      afterReject: afterRejectOneRead,
    },
    admission: { result: admissionResult, read: admissionRead, publicInbox: admissionInbox },
    pendingTwo: {
      listed: pendingTwoListed,
      promote: pendingTwoPromote,
      read: pendingTwoRead,
      publicInbox: pendingTwoInbox,
      db: pendingTwoDb,
      rejected: pendingTwoRejected,
    },
    delivery: { result: deliveryResult, read: deliveryRead, publicInbox: deliveryInbox, db: finalDb },
    form: { sessionID: formSessionID, pending: formPending, listed: formListed, read: formRead },
    previous: { started: previousStarted, hello: previousHello, create: previousCreate, read: previousRead },
    cleanup: facts.cleanup,
  },
  inferred: {
    capability: "participating permission-wait guard only",
    notFixed: "W6/W7, whole-host clear, cross-process wake, multi-connection races, production tuple and model/delivery commit barriers are not proven",
    formCoverage: "the permission-only seam does not cover a pending form wait; this is a coverage limitation, not a clear",
  },
  manifest: {
    productionEntry: false,
    productionWhitelist: false,
    productionTuple: false,
    promptAdmission: "none",
    modelRequestMeasured: false,
    externalModelEndpointMeasured: false,
    publicPermissionApi: true,
    publicFormApi: true,
    researchOnlySeam: true,
    modelUsed: false,
    credentialsRead: false,
  },
  checks: checks.entries,
  failed: failed.map((entry) => entry.name),
  notCovered: [
    "W6/W7 permission-at-admission or evidence races are not fixed",
    "whole-host clear or trusted recovery; this gate is participating permission-only",
    "cross-process and multi-connection admission/delivery races",
    "a real runner or model wait after delivery commit and before model start",
    "production entry, tuple, whitelist or the older .1/current production artifact",
    "the host's internal delivery commit barrier beyond the public/promote facts",
  ],
  scenarioError,
  reportPath,
}
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
console.log(JSON.stringify(report, null, 2))
if (!ok) process.exitCode = 1
if (!retained) {
  if (candidateScratchConfirmed) rmSync(scratchRoot, { recursive: true, force: true })
  if (previousScratchConfirmed) rmSync(previousScratchRoot, { recursive: true, force: true })
}

function ensureScratchRoot(): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
