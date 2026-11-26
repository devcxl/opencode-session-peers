/**
 * W10 isolated host driver for the pinned `.5` permission+form guard.
 *
 * This module is not executed by the offline scaffold/tests. It uses one fresh
 * local-only host, the private form-guard RPC and public form/permission/inbox
 * routes. It never calls public prompt/generate/interrupt/steer, a model,
 * credentials or the live service.
 */

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { join } from "node:path"

import { readLiveService, MISSING } from "../../harness/isolation.ts"
import { prepareScratch, sleep, type InstanceHandle } from "../../harness/instance.ts"
import { candidateLayout } from "../watchdog-61/candidate-layout.ts"
import { defaultScratchRoot, serviceJsonPath } from "../../harness/paths.ts"
import { confirmationIssue } from "./artifact.ts"
import { Checks } from "./checks.ts"
import { InstanceLedger, stopOrThrow } from "./cleanup.ts"
import { probeEnvironment } from "./environment.ts"
import { createHostApi, type HostApi, type PermissionRule } from "./host-api.ts"
import { hashFile } from "./guarded-admission-artifact.ts"
import { FORM_GUARD_ARTIFACT, FORM_GUARD_PREVIOUS } from "./form-guard-artifact.ts"
import {
  decodeAdmit,
  decodeCreated,
  decodeHello,
  decodePromote,
  decodeRead,
  type FormGuardAdmit,
  type FormGuardCapability,
  type FormGuardHello,
  type FormGuardPromote,
  type FormGuardRead,
} from "./form-guard-contract.ts"
import { inspectFormGuardDb } from "./form-guard-db.ts"
import {
  exclusiveReportPath,
  finalizeOutcome,
  finalizeScratch,
  reportWriteFailure,
  writeReportExclusive,
} from "./form-guard-report.ts"
import { formGuardPreflight } from "./form-guard-preflight.ts"
import { createFormGuardRpc, type FormGuardRpc } from "./form-guard-rpc.ts"
import {
  FormGuardSpawnError,
  awaitFormGuardBoot,
  cleanupTrackedPhase,
  spawnFormGuardInstance,
  type TrackedStopSnapshot,
} from "./form-guard-start.ts"
import {
  classifyFormGuard,
  confirmedFormGuardAdmissions,
  type PublicInboxItemFact,
  type W10ExperimentFacts,
  type W10Result,
} from "./form-guard-verdict.ts"

const PLUGIN_DIR = join(import.meta.dir, "form-guard-plugin")
const BOOT_TIMEOUT_MS = 30_000
const HELLO_TIMEOUT_MS = 15_000
const POLL_MS = 100
const PERMISSION_ACTION = "watchdog64.form-guard"
const ASK_RULE: PermissionRule = { action: PERMISSION_ACTION, resource: "*", effect: "ask" }
const FIXED_TEXT = "W10 form guard probe message"
const FORM_TITLE = "W10 form wait"
const FORM_FIELDS = [{ key: "note", type: "string" as const, title: "Note", required: true }]

const expectedCapability = (): FormGuardCapability => ({
  version: 2,
  scope: "participating-permission+form",
  assumption: "participating-writers-assumption",
  productionEligible: false,
  researchOnly: true,
})

const sameCapability = (value: FormGuardCapability | null): boolean =>
  JSON.stringify(value) === JSON.stringify(expectedCapability())

function inboxFacts(items: readonly { readonly id: string; readonly type: string; readonly delivery: string }[]): {
  readonly count: number
  readonly item: PublicInboxItemFact | null
} {
  const first = items[0]
  return {
    count: items.length,
    item:
      items.length === 1 && first !== undefined && first.type === "user" && first.delivery === "queue"
        ? { id: first.id, type: "user", delivery: "queue" }
        : null,
  }
}

async function waitHello(rpc: FormGuardRpc): Promise<FormGuardHello | null> {
  const deadline = Date.now() + HELLO_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const decoded = decodeHello(await rpc.call("hello", {}))
      if (decoded !== null) return decoded
    } catch {
      // The research plugin is still activating.
    }
    await sleep(POLL_MS)
  }
  return null
}

async function callRead(rpc: FormGuardRpc, sessionID: string): Promise<FormGuardRead> {
  const decoded = decodeRead(await rpc.call("read", { sessionID }))
  if (decoded === null) throw new Error("read contract-mismatch")
  if (decoded.sessionID !== sessionID) throw new Error("read session-mismatch")
  return decoded
}

async function callAdmit(rpc: FormGuardRpc, sessionID: string, text?: string): Promise<FormGuardAdmit> {
  const decoded = decodeAdmit(await rpc.call("admit", text === undefined ? { sessionID } : { sessionID, text }))
  if (decoded === null) throw new Error("admit contract-mismatch")
  if (decoded.sessionID !== sessionID) throw new Error("admit session-mismatch")
  return decoded
}

async function callPromote(rpc: FormGuardRpc, sessionID: string): Promise<FormGuardPromote> {
  const decoded = decodePromote(await rpc.call("promote", { sessionID }))
  if (decoded === null) throw new Error("promote contract-mismatch")
  if (decoded.sessionID !== sessionID) throw new Error("promote session-mismatch")
  return decoded
}

const blockedReport = (reason: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: false,
  blocked: true,
  reason,
  productionEligible: false,
  claimsWholeHostClear: false,
  report: null,
  isolation: { spawnState: "not-attempted", candidateSpawned: false, cleanupConfirmed: false },
  ...extra,
})

export async function runFormGuardProbe(env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown>> {
  const confirmation = confirmationIssue(env)
  if (confirmation !== undefined) return blockedReport("confirmation-required", { detail: confirmation })
  const preflight = await formGuardPreflight(FORM_GUARD_ARTIFACT)
  if (!preflight.ok) return blockedReport(preflight.reason)
  const candidatePath = FORM_GUARD_ARTIFACT.absolutePath
  const candidateHashBefore = preflight.candidateHash
  const previousW9HashBefore = preflight.previousW9Hash
  const previousW8HashBefore = preflight.previousW8Hash
  const frozenHashBefore = preflight.frozenHash
  const candidateVersionOutput = preflight.versionOutput
  const previousW9VersionOutput = preflight.previousW9VersionOutput
  const previousW8VersionOutput = preflight.previousW8VersionOutput

  const checks = new Checks()
  let scratchRoot: string
  try {
    scratchRoot = mkdtempSync(join(ensureScratchRoot(env), "watchdog-64-form-guard-"))
  } catch {
    return blockedReport("scratch-preparation-failed", {
      resources: { scratchRoot: null, created: false, retained: false, removed: false },
    })
  }
  let layout: ReturnType<typeof candidateLayout>
  let baseEnvironment: NodeJS.ProcessEnv
  try {
    layout = candidateLayout(scratchRoot, "form-guard", FORM_GUARD_ARTIFACT.channel)
    mkdirSync(join(layout.root, "home"), { recursive: true, mode: 0o700 })
    mkdirSync(join(layout.root, "tmp"), { recursive: true, mode: 0o700 })
    prepareScratch(layout, { plugins: [{ package: PLUGIN_DIR, options: {} }] })
    baseEnvironment = probeEnvironment(env, layout.root, join(layout.root, "form-guard-probe.jsonl"))
  } catch {
    // The scratch root exists on disk; report it as retained instead of
    // pretending the failed preparation left nothing behind.
    const created = existsSync(scratchRoot)
    return blockedReport("scratch-preparation-failed", {
      resources: { scratchRoot, created, retained: created, removed: false },
    })
  }
  let liveServicePath: string
  let liveBefore: ReturnType<typeof readLiveService>
  try {
    liveServicePath = serviceJsonPath(env)
    liveBefore = readLiveService(liveServicePath)
  } catch {
    return blockedReport("live-service-unreadable", {
      resources: { scratchRoot, created: true, retained: true, removed: false },
    })
  }
  const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())

  let instance: InstanceHandle | undefined
  let rpc: FormGuardRpc | undefined
  let api: HostApi | undefined
  let scenarioError: string | null = null
  let stage = "setup"
  let spawnState: "not-attempted" | "spawn-failed" | "spawn-no-pid" | "spawn-error" | "tracked" = "not-attempted"
  let result: W10Result | null = null
  let stopped = false
  let portClosed = false
  let scratchConfirmed = false
  let finalCleanupRounds: readonly TrackedStopSnapshot[] = []
  let finalDb: ReturnType<typeof inspectFormGuardDb> | null = null
  let pendingDb: ReturnType<typeof inspectFormGuardDb> | null = null

  let seamAvailable = false
  let capability: FormGuardCapability | null = null
  let createdCapability: FormGuardCapability | null = null
  let formCreatedCapability: FormGuardCapability | null = null
  let researchSessionID: string | null = null
  let foreignSessionID: string | null = null
  let formSessionID: string | null = null
  let publicDirectory: string | null = null
  let foreignDirectory: string | null = null
  let formDirectory: string | null = null
  let initialRead: FormGuardRead | null = null
  let foreignRead: FormGuardRead | null = null
  let foreignAdmit: FormGuardAdmit | null = null
  let permissionPendingListed = false
  let permissionPendingListedAfter = false
  let permissionPendingRead: FormGuardRead | null = null
  let permissionPendingReadAfter: FormGuardRead | null = null
  let permissionPendingAdmit: FormGuardAdmit | null = null
  let formPendingListed = false
  let formPendingListedAfter = false
  let formPendingRead: FormGuardRead | null = null
  let formPendingReadAfter: FormGuardRead | null = null
  let formPendingAdmit: FormGuardAdmit | null = null
  let formPendingInbox: number | null = null
  let formPendingMarkers: number | null = null
  let formCancelledResult: FormGuardAdmit | null = null
  let formCancelledRead: FormGuardRead | null = null
  let formCancelledInbox: number | null = null
  let formCancelledInboxItem: PublicInboxItemFact | null = null
  let newFormPendingRead: FormGuardRead | null = null
  let newFormPendingPromote: FormGuardPromote | null = null
  let newFormPendingInbox: number | null = null
  let newFormPendingInboxItem: PublicInboxItemFact | null = null
  let formDeliveryResult: FormGuardPromote | null = null
  let formDeliveryRead: FormGuardRead | null = null
  let formDeliveryInbox: number | null = null
  let deliveryInboxItem: PublicInboxItemFact | null = null
  let globalFormID: string | null = null
  let globalCancelled = false
  let globalRead: FormGuardRead | null = null
  let globalAdmit: FormGuardAdmit | null = null
  let globalAttempted = false
  let globalObserved = false
  let globalListedBefore = false
  let globalStillPending = false
  let globalInboxBefore: number | null = null
  let globalInboxAfter: number | null = null

  try {
    const password = `watch64-${randomUUID()}`
    stage = "spawn"
    const spawned = await spawnFormGuardInstance({
      layout,
      password,
      opencodeBin: candidatePath,
      bootTimeoutMs: BOOT_TIMEOUT_MS,
      env: baseEnvironment,
    })
    spawnState = "tracked"
    instance = spawned.handle
    ledger.add("candidate", instance)
    stage = "boot"
    await awaitFormGuardBoot(spawned, BOOT_TIMEOUT_MS)
    stage = "hello"
    api = createHostApi(instance.url, password)
    rpc = createFormGuardRpc(instance.url, password, layout.projectA)
    await api.loadLocation(layout.projectA)

    const hello = await waitHello(rpc)
    checks.add("hello.available", hello !== null, hello)
    if (hello === null) throw new Error("hello-unavailable")
    seamAvailable = hello.seamAvailable
    capability = hello.capability
    if (!seamAvailable || !sameCapability(capability)) throw new Error("capability-mismatch")

    const research = decodeCreated(await rpc.call("create", {}))
    if (research === null || research.status !== "created" || research.sessionID === null) {
      throw new Error("research-session-not-created")
    }
    createdCapability = research.capability
    researchSessionID = research.sessionID
    const researchSession = await api.getSession(researchSessionID)
    if (researchSession.id !== researchSessionID) throw new Error("research-session-id-mismatch")
    publicDirectory = researchSession.directory
    initialRead = await callRead(rpc, researchSessionID)

    const foreign = await api.createSession({ directory: layout.projectA, title: "W10 public foreign" })
    foreignSessionID = foreign.id
    const foreignSession = await api.getSession(foreignSessionID)
    if (foreignSession.id !== foreignSessionID) throw new Error("foreign-session-id-mismatch")
    foreignDirectory = foreignSession.directory
    foreignRead = await callRead(rpc, foreignSessionID)
    foreignAdmit = await callAdmit(rpc, foreignSessionID, FIXED_TEXT)

    const form = decodeCreated(await rpc.call("create", {}))
    if (form === null || form.status !== "created" || form.sessionID === null) {
      throw new Error("form-session-not-created")
    }
    formCreatedCapability = form.capability
    formSessionID = form.sessionID
    const formSession = await api.getSession(formSessionID)
    if (formSession.id !== formSessionID) throw new Error("form-session-id-mismatch")
    formDirectory = formSession.directory

    stage = "permission"
    await api.setSessionPermissions(researchSessionID, [ASK_RULE], layout.projectA)
    const permission = await api.createPermission(
      researchSessionID,
      { action: PERMISSION_ACTION, resources: [layout.projectA] },
      layout.projectA,
    )
    permissionPendingListed = (await api.listPermissions(researchSessionID, layout.projectA)).some(
      (item) => item.id === permission.id,
    )
    permissionPendingRead = await callRead(rpc, researchSessionID)
    permissionPendingAdmit = await callAdmit(rpc, researchSessionID, FIXED_TEXT)
    permissionPendingReadAfter = await callRead(rpc, researchSessionID)
    permissionPendingListedAfter = (await api.listPermissions(researchSessionID, layout.projectA)).some(
      (item) => item.id === permission.id,
    )
    await api.replyPermission(researchSessionID, permission.id, "reject", layout.projectA)

    stage = "form"
    const firstForm = await api.createForm(
      formSessionID,
      { title: `${FORM_TITLE} pending`, fields: FORM_FIELDS },
      layout.projectA,
    )
    formPendingListed = (await api.listForms(formSessionID, layout.projectA)).some(
      (item) => item.id === firstForm.id,
    )
    formPendingRead = await callRead(rpc, formSessionID)
    formPendingAdmit = await callAdmit(rpc, formSessionID, FIXED_TEXT)
    formPendingReadAfter = await callRead(rpc, formSessionID)
    formPendingListedAfter = (await api.listForms(formSessionID, layout.projectA)).some(
      (item) => item.id === firstForm.id,
    )
    formPendingInbox = (await api.inbox(formSessionID)).length
    formPendingMarkers = formPendingReadAfter.markers
    await api.cancelForm(formSessionID, firstForm.id, layout.projectA)

    formCancelledResult = await callAdmit(rpc, formSessionID, FIXED_TEXT)
    formCancelledRead = await callRead(rpc, formSessionID)
    const formCancelledItems = await api.inbox(formSessionID)
    formCancelledInbox = formCancelledItems.length
    formCancelledInboxItem = inboxFacts(formCancelledItems).item
    const inboxID = formCancelledResult.inboxID
    if (formCancelledResult.status !== "admitted" || inboxID === undefined) {
      throw new Error("form-admission-not-admitted")
    }

    const secondForm = await api.createForm(
      formSessionID,
      { title: `${FORM_TITLE} reopen`, fields: FORM_FIELDS },
      layout.projectA,
    )
    if (!(await api.listForms(formSessionID, layout.projectA)).some((item) => item.id === secondForm.id)) {
      throw new Error("second-form-not-listed")
    }
    newFormPendingRead = await callRead(rpc, formSessionID)
    newFormPendingPromote = await callPromote(rpc, formSessionID)
    const newFormPendingItems = await api.inbox(formSessionID)
    newFormPendingInbox = newFormPendingItems.length
    newFormPendingInboxItem = inboxFacts(newFormPendingItems).item
    stage = "db"
    pendingDb = inspectFormGuardDb(layout.database, {
      researchSessionID,
      foreignSessionID: foreignSessionID!,
      formSessionID,
      inboxID,
      text: FIXED_TEXT,
    })
    await api.cancelForm(formSessionID, secondForm.id, layout.projectA)

    formDeliveryResult = await callPromote(rpc, formSessionID)
    formDeliveryRead = await callRead(rpc, formSessionID)
    const formDeliveryItems = await api.inbox(formSessionID)
    formDeliveryInbox = formDeliveryItems.length
    deliveryInboxItem = inboxFacts(formDeliveryItems).item

    stage = "global"
    // Global form route. If the public route cannot create/list it, record not-observed.
    try {
      globalAttempted = true
      const global = await api.createForm("global", { title: `${FORM_TITLE} global`, fields: FORM_FIELDS }, layout.projectA)
      globalFormID = global.id
      globalListedBefore = (await api.listForms("global", layout.projectA)).some((item) => item.id === global.id)
      if (globalListedBefore) {
        globalObserved = true
        globalInboxBefore = (await api.inbox(researchSessionID)).length
        globalRead = await callRead(rpc, researchSessionID)
        globalAdmit = await callAdmit(rpc, researchSessionID, FIXED_TEXT)
        globalInboxAfter = (await api.inbox(researchSessionID)).length
        globalStillPending = (await api.listForms("global", layout.projectA)).some((item) => item.id === global.id)
        await api.cancelForm("global", global.id, layout.projectA)
        globalCancelled = true
      }
    } catch {
      globalObserved = false
      globalListedBefore = false
      globalStillPending = false
    } finally {
      if (globalFormID !== null && !globalCancelled && api !== undefined) {
        try {
          await api.cancelForm("global", globalFormID, layout.projectA)
          globalCancelled = true
        } catch {
          // A leftover global form is reported as not fully cleaned; the verdict
          // remains non-green through the observed coverage/cleanup facts.
        }
      }
    }

    stage = "stop"
    if (instance !== undefined) {
      await stopOrThrow(ledger, instance, "candidate")
      const record = ledger.records.find((entry) => entry.phase === "candidate")
      stopped = record?.state === "stopped"
      portClosed = record?.last?.portClosed === true
      scratchConfirmed = stopped && portClosed
      instance = undefined
    }
    if (
      researchSessionID !== null &&
      foreignSessionID !== null &&
      formSessionID !== null &&
      formCancelledResult !== null &&
      formCancelledResult.inboxID !== undefined
    ) {
      stage = "db-final"
      finalDb = inspectFormGuardDb(layout.database, {
        researchSessionID,
        foreignSessionID,
        formSessionID,
        inboxID: formCancelledResult.inboxID,
        text: FIXED_TEXT,
      })
    }
  } catch (error) {
    if (stage === "spawn" && spawnState === "not-attempted") {
      spawnState = error instanceof FormGuardSpawnError ? error.code : "spawn-failed"
    }
    scenarioError = safeStageError(stage, error)
  } finally {
    const record = ledger.records.find((entry) => entry.phase === "candidate")
    if (record !== undefined) {
      const cleanup = await cleanupTrackedPhase(ledger, "candidate")
      finalCleanupRounds = cleanup.rounds
      const lastRound = cleanup.rounds.at(-1)
      stopped = lastRound?.stopped ?? false
      portClosed = lastRound?.portClosed ?? false
      scratchConfirmed = stopped && portClosed
      checks.add("isolation.finalCleanup", cleanup.confirmed, {
        rounds: cleanup.rounds,
        attempts: record.attempts,
        unconfirmed: ledger.unconfirmed.map((entry) => entry.phase),
      })
      if (!cleanup.confirmed) scenarioError ??= "candidate-server-not-stopped"
    } else {
      // Nothing was tracked: never report a confirmed shutdown for a spawn that
      // failed, returned no pid, or was never attempted.
      stopped = false
      portClosed = false
      scratchConfirmed = false
      if (spawnState === "tracked") scenarioError ??= "candidate-untracked"
    }
    instance = undefined
  }

  stage = "hashes"
  let liveAfter: ReturnType<typeof readLiveService> | null = null
  let liveAfterFailed = false
  try {
    liveAfter = readLiveService(liveServicePath)
  } catch {
    liveAfterFailed = true
    scenarioError ??= "hashes:live-service-error"
  }
  let candidateHashAfter = ""
  let previousW9HashAfter = ""
  let previousW8HashAfter = ""
  let frozenHashAfter = ""
  let hashAfterFailed = false
  try {
    candidateHashAfter = await hashFile(candidatePath)
    previousW9HashAfter = await hashFile(FORM_GUARD_PREVIOUS.w9.absolutePath)
    previousW8HashAfter = await hashFile(FORM_GUARD_PREVIOUS.w8.absolutePath)
    frozenHashAfter = await hashFile(FORM_GUARD_PREVIOUS.frozen.absolutePath)
  } catch {
    hashAfterFailed = true
    scenarioError ??= "hashes:hash-after-error"
  }
  const liveUntouched = !liveAfterFailed && liveAfter !== null && liveBefore.digest === liveAfter.digest
  const artifactsUnchanged =
    !hashAfterFailed &&
    candidateHashAfter === candidateHashBefore &&
    previousW9HashAfter === previousW9HashBefore &&
    previousW8HashAfter === previousW8HashBefore &&
    frozenHashAfter === frozenHashBefore
  const facts: W10ExperimentFacts = {
    artifactPinned: true,
    artifactIssue: null,
    seamAvailable,
    capability,
    createdCapability,
    formCreatedCapability,
    expectedDirectory: layout.projectA,
    publicDirectory,
    foreignDirectory,
    formDirectory,
    researchSessionID,
    foreignSessionID,
    formSessionID,
    initialRead,
    foreign: { read: foreignRead, admit: foreignAdmit, guardRow: finalDb?.foreignGuardRow ?? null },
    permissionPending: {
      listed: permissionPendingListed,
      listedAfter: permissionPendingListedAfter,
      read: permissionPendingRead,
      readAfterAdmit: permissionPendingReadAfter,
      admit: permissionPendingAdmit,
    },
    formPending: {
      listed: formPendingListed,
      listedAfter: formPendingListedAfter,
      read: formPendingRead,
      readAfterAdmit: formPendingReadAfter,
      admit: formPendingAdmit,
      inboxPending: formPendingInbox,
      markers: formPendingMarkers,
    },
    formCancelledAdmission: {
      result: formCancelledResult,
      read: formCancelledRead,
      publicInbox: formCancelledInbox,
      publicInboxItem: formCancelledInboxItem,
    },
    newFormPending: {
      read: newFormPendingRead,
      promote: newFormPendingPromote,
      publicInbox: newFormPendingInbox,
      publicInboxItem: newFormPendingInboxItem,
      db: pendingDb,
    },
    formCancelledDelivery: {
      result: formDeliveryResult,
      read: formDeliveryRead,
      publicInbox: formDeliveryInbox,
      publicInboxItem: deliveryInboxItem,
      db: finalDb,
    },
    global: {
      attempted: globalAttempted,
      observed: globalObserved,
      listedBefore: globalListedBefore,
      cancelled: globalCancelled,
      stillPending: globalStillPending,
      publicInboxBefore: globalInboxBefore,
      publicInboxAfter: globalInboxAfter,
      read: globalRead,
      admit: globalAdmit,
    },
    cleanup: {
      candidateStopped: stopped,
      candidatePortClosed: portClosed,
      previousStarted: false,
      previousStopped: false,
      previousPortClosed: false,
      liveUntouched,
      artifactsUnchanged,
    },
    failure: scenarioError,
  }
  result = classifyFormGuard(facts)
  checks.add("verdict", result.verdict === "verified-participating-permission-form-guard", {
    verdict: result.verdict,
    reason: result.reason,
  })
  checks.equal("productionEligible", result.productionEligible, false)
  checks.equal("claimsWholeHostClear", result.claimsWholeHostClear, false)
  checks.equal("participatingScope", result.participatingScope, "participating-permission+form")
  checks.equal("globalFormCoverage", result.globalFormCoverage, "observed")

  const baseOk = checks.failed.length === 0 && scenarioError === null && result.green
  const keepScratch = env["WATCH64_KEEP_SCRATCH"] === "1"
  let reportPath: string
  try {
    reportPath = exclusiveReportPath(ensureScratchRoot(env))
  } catch {
    process.exitCode = 1
    return {
      ...reportWriteFailure(null),
      resources: { scratchRoot, created: true, retained: true, removed: false },
    }
  }
  const scratchFinal = finalizeScratch({
    scratchRoot,
    confirmed: scratchConfirmed,
    keep: keepScratch,
    runOk: baseOk,
  })
  if (scratchFinal.error !== null) {
    checks.add("isolation.scratchRemoved", false, scratchFinal)
  } else if (!keepScratch && baseOk) {
    checks.add("isolation.scratchRemoved", scratchFinal.removed, scratchFinal)
  }
  const failed = checks.failed
  const outcome = finalizeOutcome({
    verdict: result.verdict,
    green: result.green,
    blocked: result.blocked,
    reason: result.reason,
    scenarioError,
    failedChecks: failed.map((entry) => entry.name),
    scratch: scratchFinal,
    scratchConfirmed,
  })
  const retained = scratchFinal.retained
  const report = {
    ok: outcome.ok,
    failure: outcome.reason,
    verdict: outcome.verdict,
    green: outcome.green,
    blocked: outcome.blocked,
    productionEligible: result.productionEligible,
    claimsWholeHostClear: result.claimsWholeHostClear,
    participatingScope: result.participatingScope,
    globalFormCoverage: result.globalFormCoverage,
    reason: outcome.reason,
    guard: { confirmation: true, composition: "actual-host-private-rpc", model: "none" },
    artifact: {
      candidate: {
        path: candidatePath,
        sha256Before: candidateHashBefore,
        sha256After: candidateHashAfter,
        unchanged: candidateHashAfter === candidateHashBefore,
        versionOutput: candidateVersionOutput,
        version: FORM_GUARD_ARTIFACT.version,
        channel: FORM_GUARD_ARTIFACT.channel,
      },
      previous: {
        w9: {
          path: FORM_GUARD_PREVIOUS.w9.absolutePath,
          sha256Before: previousW9HashBefore,
          sha256After: previousW9HashAfter,
          versionOutput: previousW9VersionOutput,
          version: FORM_GUARD_PREVIOUS.w9.version,
          channel: FORM_GUARD_PREVIOUS.w9.channel,
        },
        w8: {
          path: FORM_GUARD_PREVIOUS.w8.absolutePath,
          sha256Before: previousW8HashBefore,
          sha256After: previousW8HashAfter,
          versionOutput: previousW8VersionOutput,
          version: FORM_GUARD_PREVIOUS.w8.version,
          channel: FORM_GUARD_PREVIOUS.w8.channel,
        },
        frozen: {
          path: FORM_GUARD_PREVIOUS.frozen.absolutePath,
          sha256Before: frozenHashBefore,
          sha256After: frozenHashAfter,
        },
      },
    },
    isolation: {
      liveServiceDigestBefore: liveBefore.digest,
      liveServiceDigestAfter: liveAfter?.digest ?? null,
      liveServiceReadAfterFailed: liveAfterFailed,
      liveServiceUntouched: liveUntouched,
      serviceJsonState: liveBefore.digest === MISSING ? "missing" : "present",
      spawnState,
      candidateSpawned: spawnState === "tracked",
      tracked: ledger.records.length,
      cleanupConfirmed: scratchConfirmed,
      finalCleanupRounds,
      servers: ledger.records.map((entry) => ({
        phase: entry.phase,
        pid: entry.handle.pid,
        port: entry.handle.port,
        stopped: entry.last?.stopped ?? false,
        portClosed: entry.last?.portClosed ?? false,
        observed: entry.last?.observed ?? "not stopped",
        attempts: entry.attempts,
        confirmed: entry.state === "stopped",
      })),
      previous: { started: false, reason: "not-started" },
    },
    resources: {
      scratchRoot,
      database: layout.database,
      serverLog: layout.serverLog,
      retained,
      scratchConfirmed,
      scratchFinal,
    },
    measured: {
      hello: { seamAvailable, capability },
      researchSessionID,
      foreignSessionID,
      formSessionID,
      publicDirectory,
      foreignDirectory,
      formDirectory,
      initialRead,
      foreign: { read: foreignRead, admit: foreignAdmit, guardRow: finalDb?.foreignGuardRow ?? null },
      permissionPending: facts.permissionPending,
      formPending: facts.formPending,
      formCancelledAdmission: facts.formCancelledAdmission,
      newFormPending: facts.newFormPending,
      formCancelledDelivery: facts.formCancelledDelivery,
      global: facts.global,
      cleanup: facts.cleanup,
      confirmedAdmissions: confirmedFormGuardAdmissions(facts),
    },
    inferred: {
      capability: "participating permission+form guard only",
      notFixed: "whole-host clear, cross-process/multi-connection races, W6/W7, runner/model startup window and production tuple are not proven",
      db: "DB facts are one read-only snapshot, not the host admission/delivery commit instant",
    },
    manifest: {
      productionEntry: false,
      productionWhitelist: false,
      productionTuple: false,
      promptAdmission: "no-public-session-prompt",
      publicSessionPromptCalls: 0,
      guardedResearchAdmissionsConfirmed: confirmedFormGuardAdmissions(facts),
      guardedResearchAdmissionKind: "research-only-user-inbox-queue",
      modelRequestMeasured: false,
      externalModelEndpointMeasured: false,
      publicPermissionApi: true,
      publicFormApi: true,
      publicGlobalFormRouteAttempted: facts.global.attempted,
      publicGlobalFormCancelSucceeded: facts.global.cancelled,
      researchOnlySeam: true,
      modelUsed: false,
      credentialsRead: false,
    },
    checks: checks.entries,
    failed: failed.map((entry) => entry.name),
    notCovered: [
      "W6/W7 permission-at-admission or evidence races are not fixed",
      "whole-host clear or trusted recovery; this gate is participating permission+form only",
      "cross-process and multi-connection admission/delivery races",
      "a real runner or model wait after delivery commit and before model start",
      "production entry, tuple, whitelist or the older .1/current production artifact",
      "the host internal commit barrier beyond public/private response facts",
    ],
    scenarioError,
    reportPath,
  }
  try {
    writeReportExclusive(reportPath, report)
  } catch {
    console.error("report-write-failed")
    process.exitCode = 1
    return reportWriteFailure(reportPath, {
      resources: {
        scratchRoot,
        retained: scratchFinal.retained,
        removed: scratchFinal.removed,
        scratchConfirmed,
      },
    })
  }
  const written = { ...report, reportWritten: true }
  console.log(JSON.stringify(written, null, 2))
  if (!outcome.ok) process.exitCode = 1
  return written
}

function safeStageError(stage: string, error: unknown): string {
  const name = error instanceof Error ? error.name : ""
  const safe =
    error instanceof FormGuardSpawnError
      ? error.code
      : name === "HostApiError" || name === "ProbeRpcError" || name === "GuardedDbError"
        ? name
        : "host-error"
  return `${stage}:${safe}`
}


function ensureScratchRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = defaultScratchRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
