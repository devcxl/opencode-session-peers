/**
 * W1 private research entry: actual host + actual plugin modules composition.
 *
 * This is NOT the production plugin entry, not a whitelist/tuple change and not
 * a production RPC extension. It imports the committed host ports and watchdog
 * modules and supplies only the wiring plus a private observation/control RPC.
 * It never prompts, generates, interrupts, steers or calls a model.
 */

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { Database } from "bun:sqlite"

import type { Plugin } from "@opencode/plugin"

import { parseConfig } from "../../../../src/config.ts"
import type { AskRecord, ReplyRecord } from "../../../../src/domain/types.ts"
import type { WatchObservationView, WatchTaskRecord, WatchTaskView } from "../../../../src/domain/watch.ts"
import type { CorrectionDeliveryPort } from "../../../../src/host/correction-delivery.ts"
import { createHost } from "../../../../src/host/index.ts"
import type { SessionObservationEvidence, SessionObservationPort } from "../../../../src/host/observation.ts"
import type { PermissionLookup } from "../../../../src/host/permission.ts"
import type { RecordStore } from "../../../../src/host/storage.ts"
import { watchLedgerPath } from "../../../../src/host/watch.ts"
import { sessionAtLocation } from "../../../../src/watch/access.ts"
import { createDelegationAuthority, createScopeFactReader } from "../../../../src/watch/delegation-authority.ts"
import { createCorrectionExecutor } from "../../../../src/watch/executor.ts"
import { createWatchObserver } from "../../../../src/watch/observe.ts"
import type { WatchRecoveryPayload } from "../../../../src/watch/recovery-contract.ts"
import { recoveryEvidencePortWithVerifiedTuples } from "../../../../src/watch/recovery-evidence-port.ts"
import type { RecoveryEvidence } from "../../../../src/watch/recovery-evidence.ts"
import { watchRecoveryRpc } from "../../../../src/watch/recovery-rpc.ts"
import { createWatchApplication, type WatchOutcome } from "../../../../src/watch/service.ts"
import {
  coordinateWatchShutdown,
} from "../../../../src/watch/shutdown.ts"
import {
  createTaskStopCoordinator,
  type TaskStopCoordinator,
  type TaskStopReport,
} from "../../../../src/watch/task-stop.ts"
import type { SafeSnapshotSummary } from "../safe-facts.ts"
import { W1_CANDIDATE_TUPLE, WATCH_RPC_ID } from "./protocol.ts"

type WatchModeValue = "alert" | "limited-correction"
type RecoveryIntentValue = "transfer-only" | "resume-monitoring"

interface SafeTask {
  readonly taskID: string
  readonly initiatorSessionID: string
  readonly targetSessionID: string
  readonly mode: string
  readonly watchState: string
  readonly taskState: string
  readonly version: number
  readonly generation: number
  readonly ownership: string
  readonly participation: string
  readonly attempts: { readonly used: number; readonly limit: number }
  readonly pauseKind: string | null
}

interface SafeOutcome {
  readonly ok: boolean
  readonly task: SafeTask | null
  readonly failure: { readonly code: string; readonly reason: string } | null
  readonly created: boolean
  readonly duplicate: boolean
  readonly changed: boolean
}

interface SafeStop {
  readonly taskID: string
  readonly barrier: string
  readonly drained: boolean
  readonly timedOut: boolean
  readonly quiesced: boolean
  readonly reason: string | null
}

interface SafeEvidence {
  readonly kind: "stable" | "missing"
  readonly reason: string | null
  readonly directory: string | null
  readonly boot: string | null
  readonly incarnation: string | null
  readonly revision: number | null
  readonly inboxCursor: number | null
  readonly inboxOrdinal: number | null
  readonly coverage: string | null
  readonly executionState: string | null
}

interface SafeObservation {
  readonly state: string
  readonly reason: string | null
  readonly observedAt: number | null
  readonly trusted: boolean
  readonly waitsPartial: boolean
  readonly waitsTruncated: boolean
}

interface SafeRecovery {
  readonly ok: boolean
  readonly operation: string
  readonly task: SafeTask | null
  readonly review: {
    readonly branch: string
    readonly intent: string
    readonly newOwnerActivation: string
    readonly targetSessionID: string
    readonly mode: string
    readonly resultingWatchState: string | null
    readonly expectedTaskVersion: number
    readonly oldOwnerActivation: string
    readonly oldGeneration: number
  } | null
  readonly missingEvidence: string | null
  readonly failure: { readonly code: string; readonly reason: string } | null
}

function safeTask(task: WatchTaskView | null): SafeTask | null {
  if (task === null) return null
  return {
    taskID: task.taskID,
    initiatorSessionID: task.initiatorSessionID,
    targetSessionID: task.targetSessionID,
    mode: task.mode,
    watchState: task.watchState,
    taskState: task.taskState,
    version: task.version,
    generation: task.generation,
    ownership: task.ownership,
    participation: task.participation,
    attempts: { used: task.attempts.used, limit: task.attempts.limit },
    pauseKind: task.pause === null ? null : task.pause.kind,
  }
}

function safeOutcome(outcome: WatchOutcome): SafeOutcome {
  return {
    ok: outcome.ok,
    task: safeTask(outcome.task),
    failure: outcome.failure === null ? null : { code: outcome.failure.code, reason: outcome.failure.reason },
    created: outcome.created,
    duplicate: outcome.duplicate,
    changed: outcome.changed,
  }
}

function safeStop(stop: TaskStopReport): SafeStop {
  return {
    taskID: stop.taskID,
    barrier: stop.barrier,
    drained: stop.drained,
    timedOut: stop.timedOut,
    quiesced: stop.quiesced,
    reason: stop.reason,
  }
}

function safeEvidence(evidence: RecoveryEvidence | null): SafeEvidence | null {
  if (evidence === null) return null
  if (evidence.kind === "missing")
    return {
      kind: "missing",
      reason: evidence.reason,
      directory: null,
      boot: null,
      incarnation: null,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      coverage: null,
      executionState: null,
    }
  return {
    kind: "stable",
    reason: null,
    directory: evidence.directory,
    boot: evidence.boot,
    incarnation: evidence.incarnation,
    revision: evidence.revision,
    inboxCursor: evidence.inboxCursor,
    inboxOrdinal: evidence.inboxOrdinal,
    coverage: evidence.coverage.inbox,
    executionState: evidence.execution.state,
  }
}

function safeObservation(observation: WatchObservationView | null): SafeObservation | null {
  if (observation === null) return null
  return {
    state: observation.state,
    reason: observation.reason,
    observedAt: observation.observedAt,
    trusted: observation.trusted,
    waitsPartial: observation.waitsPartial,
    waitsTruncated: observation.waitsTruncated,
  }
}

/**
 * Metadata-only view of one actual `session.observe` result. The items, text
 * and reply content stay out; only the fence fields and counts are copied.
 */
function safeSnapshot(
  evidence: SessionObservationEvidence,
  requestedSessionID: string,
): SafeSnapshotSummary {
  if (evidence.kind === "unknown") {
    return {
      kind: "unknown",
      reason: evidence.reason,
      requestedSessionID,
      sessionID: null,
      directory: null,
      contractVersion: null,
      boot: null,
      incarnation: null,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      observedAt: null,
      execution: null,
      coverage: null,
      formsCount: null,
      retryPresent: null,
      inboxCount: null,
    }
  }
  if (evidence.kind === "unavailable") {
    return {
      kind: "unavailable",
      reason: evidence.reason,
      requestedSessionID,
      sessionID: null,
      directory: null,
      contractVersion: evidence.contractVersion,
      boot: evidence.boot,
      incarnation: evidence.incarnation,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      observedAt: evidence.observedAt,
      execution: null,
      coverage: null,
      formsCount: null,
      retryPresent: null,
      inboxCount: null,
    }
  }
  return {
    kind: "available",
    reason: null,
    requestedSessionID,
    sessionID: evidence.sessionID,
    directory: evidence.location.directory,
    contractVersion: evidence.contractVersion,
    boot: evidence.boot,
    incarnation: evidence.incarnation,
    revision: evidence.cursor.revision,
    inboxCursor: evidence.inbox.cursor,
    inboxOrdinal: evidence.inbox.ordinal,
    observedAt: evidence.observedAt,
    execution: {
      state: evidence.execution.state,
      claimed: evidence.execution.claimed,
      lastBusyAt: evidence.execution.lastBusyAt,
      lastIdleAt: evidence.execution.lastIdleAt,
      outcome: evidence.execution.outcome,
    },
    coverage: {
      execution: evidence.coverage.execution,
      forms: evidence.coverage.forms,
      retry: evidence.coverage.retry,
      inbox: evidence.coverage.inbox,
    },
    formsCount: evidence.forms.length,
    retryPresent: evidence.retry !== null,
    inboxCount: evidence.inbox.items.length,
  }
}

function safeRecovery(payload: WatchRecoveryPayload, operation: string): SafeRecovery {
  const review = payload.review
  return {
    ok: payload.ok,
    operation,
    task: safeTask(payload.task),
    review:
      review === null
        ? null
        : {
            branch: review.branch,
            intent: review.intent,
            newOwnerActivation: review.newOwnerActivation,
            targetSessionID: review.targetSessionID,
            mode: review.mode,
            resultingWatchState: review.resultingWatchState,
            expectedTaskVersion: review.expectedTaskVersion,
            oldOwnerActivation: review.oldOwnerActivation,
            oldGeneration: review.oldGeneration,
          },
    missingEvidence: payload.missingEvidence,
    failure: payload.failure === null ? null : { code: payload.failure.code, reason: payload.failure.reason },
  }
}

/**
 * Minimal read-only inspection of the plugin's own ledger.
 *
 * It answers only "is there an unconsumed recovery challenge for this task and
 * which activation does it name". The challenge nonce, terms, goal and raw
 * rows never leave the query. The connection is own, short-lived and read-only.
 */
interface PendingReviewRead {
  readonly available: boolean
  readonly pendingReview: boolean
  readonly expiresAt: number | null
  readonly ownerActivation: string | null
}

function readPendingReview(path: string, taskID: string): PendingReviewRead {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const row = database
      .query(
        `SELECT expires_at, new_owner_activation
         FROM watch_recovery_challenges
         WHERE task_id = ? AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(taskID) as { expires_at?: unknown; new_owner_activation?: unknown } | null
    if (row === null) return { available: true, pendingReview: false, expiresAt: null, ownerActivation: null }
    return {
      available: true,
      pendingReview: true,
      expiresAt: typeof row.expires_at === "number" && Number.isFinite(row.expires_at) ? row.expires_at : null,
      ownerActivation:
        typeof row.new_owner_activation === "string" && row.new_owner_activation.length > 0
          ? row.new_owner_activation
          : null,
    }
  } catch {
    return { available: false, pendingReview: false, expiresAt: null, ownerActivation: null }
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

class InputError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function inputRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new InputError("input must be an object")
  const known = new Set(allowed)
  for (const key of Object.keys(value)) if (!known.has(key)) throw new InputError("unexpected input key")
  return value
}

function requiredString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value !== "string" || value.length === 0) throw new InputError(`${key} must be a non-empty string`)
  return value
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.length === 0) throw new InputError(`${key} must be a non-empty string`)
  return value
}

function requiredPositive(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new InputError(`${key} must be a positive integer`)
  return value
}

function optionalPositive(source: Record<string, unknown>, key: string): number | undefined {
  if (source[key] === undefined) return undefined
  return requiredPositive(source, key)
}

function requiredLiteral<const Values extends readonly string[]>(
  source: Record<string, unknown>,
  key: string,
  values: Values,
): Values[number] {
  const value = source[key]
  for (const candidate of values) if (value === candidate) return candidate
  throw new InputError(`${key} has an unknown value`)
}

const WATCH_DEFINITION = {
  id: WATCH_RPC_ID,
  methods: {
    hello: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    enroll: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    pauseAndAwait: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    recovery: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    show: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    inspect: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    diagnostics: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
  },
  events: {},
} as const

export async function setupWatchProbe(
  context: Plugin.Context,
  testOptions: { readonly sqliteVersion?: string } = {},
): Promise<() => Promise<void>> {
    const host = createHost(context)
    const { config } = parseConfig(host.options)
    if (!config.enabled) throw new Error("the W1 watch probe requires an enabled plugin")
    const logPath = process.env["WATCH64_PROBE_LOG"]
    const log = (record: Readonly<Record<string, unknown>>): void => {
      if (logPath === undefined || logPath.length === 0) return
      try {
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
        appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...record })}\n`, { mode: 0o600 })
      } catch {
        // Probe evidence must never fail the host action.
      }
    }

    const activationID = randomUUID()
    const ledgerPath = watchLedgerPath()
    const scopeOf = createScopeFactReader({
      configScope: config.scope,
      directory: host.location.directory,
      sessions: host.sessions,
      peers: host.storage.peers,
    })
    const correctionPolicy = {
      observationMs: config.watch.correctionObservationMs,
      windowMs: config.watch.correctionWindowMs,
    }
    const recoveryScopeFor = async (sessionID: string) => {
      if (!(await sessionAtLocation(host.sessions, sessionID, host.location.directory))) return null
      const scope = await scopeOf(sessionID)
      return scope === null ? null : { directory: host.location.directory, peerScope: scope.scope }
    }

    let deliverySends = 0
    let observationReads = 0
    let snapshotReads = 0
    let permissionReads = 0
    let askReads = 0
    let replyReads = 0
    let lastEvidence: RecoveryEvidence | null = null
    /** A function boundary keeps the closure write visible to the type checker. */
    const lastCollected = (): RecoveryEvidence | null => lastEvidence
    /**
     * The bucket of the recovery call currently running, or null outside one.
     * At most two entries: the collector's current A/B reads. It is cleared
     * after each call and never consulted as a stability baseline.
     */
    let currentSnapshots: SafeSnapshotSummary[] | null = null
    const pauseReports = new Map<string, Promise<TaskStopReport>>()

    const observation: SessionObservationPort | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            read: async (sessionID, options) => {
              snapshotReads += 1
              const evidence = await host.sessionObservation!.read(sessionID, options)
              if (currentSnapshots !== null && currentSnapshots.length < 2)
                currentSnapshots.push(safeSnapshot(evidence, sessionID))
              return evidence
            },
            diagnostics: () => host.sessionObservation!.diagnostics(),
          }
    const permissions: PermissionLookup | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            list: (sessionID) => {
              permissionReads += 1
              return host.permissions.list(sessionID)
            },
          }
    const asks: RecordStore<AskRecord> | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            ...host.storage.asks,
            list: async () => {
              askReads += 1
              return host.storage.asks.list()
            },
          }
    const replies: RecordStore<ReplyRecord> | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            ...host.storage.replies,
            read: async (id) => {
              replyReads += 1
              return host.storage.replies.read(id)
            },
            list: async () => {
              replyReads += 1
              return host.storage.replies.list()
            },
          }
    const source =
      observation === undefined || permissions === undefined || asks === undefined || replies === undefined
        ? undefined
        : { observation, permissions, asks, replies }

    const candidateBuilder = recoveryEvidencePortWithVerifiedTuples([W1_CANDIDATE_TUPLE])
    /**
     * H1 discriminator: the candidate factory accepts only a matching
     * appName/version/platform/arch tuple and a complete source port set.
     */
    const evidencePortAvailable = (): boolean =>
      candidateBuilder({ runtime: host.runtime, source, now: () => host.scheduler.now() }) !== undefined

    let observerRaw: ReturnType<typeof createWatchObserver> | undefined
    let observer:
      | (ReturnType<typeof createWatchObserver> & {
          readonly observationFor: (taskID: string) => WatchObservationView | null
          readonly refresh: (taskID: string) => Promise<WatchObservationView | null>
        })
      | undefined
    let executor: ReturnType<typeof createCorrectionExecutor> | undefined
    let taskStop: TaskStopCoordinator | undefined
    let watchRef: { isClosing(): boolean } | undefined
    let rpcRegistration: { dispose(): Promise<void> } | undefined

    const watch = createWatchApplication({
      ledgerPath,
      activationID,
      runtime: host.runtime,
      ...(testOptions.sqliteVersion === undefined ? {} : { sqliteVersion: testOptions.sqliteVersion }),
      now: () => host.scheduler.now(),
      onChanged: () => undefined,
      sessionAtLocation: (sessionID) =>
        sessionAtLocation(host.sessions, sessionID, host.location.directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      policy: correctionPolicy,
      delegation: (ledger) =>
        createDelegationAuthority({
          ledger,
          sessions: host.sessions,
          scopeOf,
          activationID,
          closing: () => watchRef?.isClosing() ?? true,
          now: () => host.scheduler.now(),
        }),
      onTaskPaused: (task: WatchTaskRecord) => {
        const report = taskStop?.begin(task)
        if (report !== undefined) pauseReports.set(task.taskID, report)
        return report
      },
      recoveryPort: () => {
        const port = candidateBuilder({
          runtime: host.runtime,
          source,
          now: () => host.scheduler.now(),
        })
        const evidence = port === undefined
          ? undefined
          : async (input: { readonly sessionID: string; readonly taskID: string }) => {
              const result = await port(input)
              lastEvidence = result
              return result
            }
        return {
          scope: recoveryScopeFor,
          ...(evidence === undefined ? {} : { evidence }),
          sessionFacts: async (sessionID: string) => {
            try {
              const session = await host.sessions.get(sessionID)
              return { parentID: session.parentID ?? null, directory: session.directory }
            } catch {
              return null
            }
          },
        }
      },
    })
    watchRef = watch

    const authority = watch.correctionAuthority()
    if (authority === undefined) {
      const status = watch.status()
      throw new Error(`the W1 watch probe has no correction authority: ${status.reason ?? "ledger unavailable"}`)
    }
    const delivery: CorrectionDeliveryPort = {
      send: async (request) => {
        deliverySends += 1
        return host.correctionDelivery.send(request)
      },
    }
    executor = createCorrectionExecutor({
      authority,
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      refreshObservation: async (taskID) => (await observer?.refresh(taskID)) ?? null,
      markOwnReservation: (taskID, fromVersion, toVersion) =>
        observer?.markOwnReservation(taskID, fromVersion, toVersion),
      sameLocation: (sessionID) => sessionAtLocation(host.sessions, sessionID, host.location.directory),
      checkDelegatedAuthority: (taskID) => watch.checkDelegatedAuthority(taskID),
      runtime: () => {
        const status = watch.status()
        return {
          appVersion: status.appVersion,
          platform: status.platform,
          arch: status.arch,
          sqliteVersion: status.sqliteVersion,
          journalMode: status.journalMode,
          synchronous: status.synchronous,
          busyTimeoutMs: status.busyTimeoutMs,
          filesystem: status.filesystem,
        }
      },
      delivery,
      activationID,
      now: () => host.scheduler.now(),
      policy: correctionPolicy,
      warn: () => undefined,
    })

    observerRaw = createWatchObserver({
      config: config.watch,
      directory: host.location.directory,
      sessions: host.sessions,
      permissions: host.permissions,
      events: host.events,
      scheduler: host.scheduler,
      store: watch,
      asks: host.storage.asks,
      replies: host.storage.replies,
      onChanged: () => undefined,
      onSample: (taskID) => executor?.kick(taskID),
      warn: () => undefined,
    })
    observer = {
      ...observerRaw,
      observationFor: (taskID) => {
        observationReads += 1
        return observerRaw!.observationFor(taskID)
      },
      refresh: (taskID) => {
        observationReads += 1
        return observerRaw!.refresh(taskID)
      },
    }
    observer.start()
    taskStop = createTaskStopCoordinator({
      executor,
      observer,
      service: watch,
      warn: () => undefined,
    })

    const handlers: {
      [K in keyof typeof WATCH_DEFINITION.methods]: (input: unknown) => Promise<unknown>
    } = {
      async hello(input: unknown) {
        inputRecord(input, [])
        return {
          ok: true,
          version: host.runtime.appVersion,
          directory: host.location.directory,
          activationID,
          enabled: config.enabled,
          runtime: {
            appName: host.runtime.appName,
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
          },
        }
      },

      async enroll(input: unknown) {
        try {
          const source = inputRecord(input, ["callerSessionID", "targetSessionID", "requestID", "goal", "mode"])
          const targetSessionID = optionalString(source, "targetSessionID")
          const mode = optionalString(source, "mode")
          const outcome = watch.enroll({
            callerSessionID: requiredString(source, "callerSessionID"),
            requestID: requiredString(source, "requestID"),
            goal: requiredString(source, "goal"),
            ...(targetSessionID === undefined ? {} : { targetSessionID }),
            ...(mode === undefined ? {} : { mode }),
          })
          log({ kind: "watch-op", op: "enroll", ok: outcome.ok, taskID: outcome.task?.taskID ?? null })
          return { ok: true, outcome: safeOutcome(outcome) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async pauseAndAwait(input: unknown) {
        try {
          const source = inputRecord(input, ["callerSessionID", "taskID", "expectedVersion"])
          const taskID = requiredString(source, "taskID")
          const outcome = watch.control({
            callerSessionID: requiredString(source, "callerSessionID"),
            taskID,
            expectedVersion: requiredPositive(source, "expectedVersion"),
            operation: "pause",
          })
          const stop = outcome.ok ? await pauseReports.get(taskID) : undefined
          log({
            kind: "watch-op",
            op: "pause",
            ok: outcome.ok,
            taskID,
            quiesced: stop?.quiesced ?? null,
          })
          return { ok: true, outcome: safeOutcome(outcome), stop: stop === undefined ? null : safeStop(stop) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async recovery(input: unknown) {
        try {
          const source = inputRecord(input, [
            "operation",
            "sessionID",
            "taskID",
            "mode",
            "intent",
            "expectedVersion",
            "challenge",
            "termsDigest",
            "deployment",
          ])
          const operation = requiredLiteral(source, "operation", ["view", "prepare", "confirm"] as const)
          const sessionID = requiredString(source, "sessionID")
          const taskID = requiredString(source, "taskID")
          const mode = requiredLiteral(source, "mode", ["alert", "limited-correction"] as const) as WatchModeValue
          const intent = requiredLiteral(source, "intent", ["transfer-only", "resume-monitoring"] as const) as RecoveryIntentValue
          const expectedVersion = optionalPositive(source, "expectedVersion")
          const challenge = optionalString(source, "challenge")
          const termsDigest = optionalString(source, "termsDigest")
          const deployment = optionalString(source, "deployment")
          if (operation !== "view" && expectedVersion === undefined) return { ok: false, reason: "invalid-input" }
          if (operation === "confirm" && (challenge === undefined || termsDigest === undefined))
            return { ok: false, reason: "invalid-input" }
          const request: Record<string, unknown> = {
            operation,
            branch: "ordinary",
            sessionID,
            taskID,
            mode,
            intent,
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            ...(challenge === undefined ? {} : { challenge }),
            ...(termsDigest === undefined ? {} : { termsDigest }),
            ...(deployment === undefined ? {} : { deployment }),
          }

          const beforeTask =
            operation === "confirm" ? watch.show({ sessionID, taskID }).task : null
          const beforeObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(taskID) : null
          const beforeReads = observationReads
          const beforeCounts = { snapshots: snapshotReads, permissions: permissionReads, asks: askReads, replies: replyReads }
          const portAvailable = evidencePortAvailable()
          lastEvidence = null
          currentSnapshots = []
          let payload: WatchRecoveryPayload | undefined
          let snapshots: readonly SafeSnapshotSummary[] = []
          try {
            payload = await watchRecoveryRpc(
              {
                enabled: true,
                watch,
                sessions: host.sessions,
                directory: host.location.directory,
                scopeFor: recoveryScopeFor,
              },
              request,
            )
          } finally {
            // This bucket is the current call's two reads only.
            snapshots = currentSnapshots
            currentSnapshots = null
          }
          if (payload === undefined) throw new Error("the recovery call returned no payload")
          const afterObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(taskID) : null
          const reads = {
            snapshots: snapshotReads - beforeCounts.snapshots,
            permissions: permissionReads - beforeCounts.permissions,
            asks: askReads - beforeCounts.asks,
            replies: replyReads - beforeCounts.replies,
          }
          let oldFinalizer: { readonly quiesced: boolean; readonly reason: string | null } | null = null
          if (operation === "confirm" && payload.ok && beforeTask !== null && beforeTask.ownership === "this-instance" && executor !== undefined) {
            oldFinalizer = await executor.finalizeTaskQuiescence({
              taskID,
              ownerActivation: activationID,
              generation: beforeTask.generation,
              drained: true,
              timedOut: false,
            })
          }
          const evidenceNow = lastCollected()
          const evidenceMissing = evidenceNow?.kind === "missing" ? evidenceNow.reason : null
          log({
            kind: "watch-op",
            op: `recovery-${operation}`,
            ok: payload.ok,
            taskID,
            // Typed contract metadata only; a transport error never reaches here.
            failureCode: payload.failure?.code ?? null,
            missingReason: payload.missingEvidence ?? evidenceMissing,
            evidenceMissing,
            portAvailable,
            snapshotsRead: reads.snapshots,
            assistantReads: observationReads - beforeReads,
            challenge: operation === "prepare" && payload.challenge !== null,
            oldFinalizerQuiesced: oldFinalizer?.quiesced ?? null,
          })
          return {
            ok: true,
            operation,
            payload: safeRecovery(payload, operation),
            challenge: operation === "prepare" ? (payload.challenge?.challenge ?? null) : null,
            termsDigest: operation === "prepare" ? (payload.challenge?.termsDigest ?? null) : null,
            evidence: safeEvidence(evidenceNow),
            evidenceMissing,
            portAvailable,
            snapshots,
            reads,
            observerBefore: safeObservation(beforeObservation),
            observerAfter: safeObservation(afterObservation),
            observationReads: observationReads - beforeReads,
            oldTask: safeTask(beforeTask),
            oldFinalizer,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async show(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "taskID"])
          const taskID = optionalString(source, "taskID")
          const outcome = watch.show({
            sessionID: requiredString(source, "sessionID"),
            ...(taskID === undefined ? {} : { taskID }),
          })
          return { ok: true, outcome: safeOutcome(outcome) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async inspect(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "taskID"])
          const sessionID = requiredString(source, "sessionID")
          const taskID = requiredString(source, "taskID")
          const outcome = watch.show({ sessionID, taskID })
          const pending =
            outcome.ok && outcome.task !== null
              ? readPendingReview(ledgerPath, taskID)
              : { available: true, pendingReview: false, expiresAt: null, ownerActivation: null }
          log({
            kind: "watch-op",
            op: "inspect",
            ok: outcome.ok,
            taskID,
            pendingReview: pending.available ? pending.pendingReview : null,
          })
          return {
            ok: true,
            outcome: safeOutcome(outcome),
            inspection:
              outcome.ok && outcome.task !== null
                ? {
                    available: pending.available,
                    pendingReview: pending.available ? pending.pendingReview : false,
                    expiresAt: pending.expiresAt,
                    ownerActivation: pending.ownerActivation,
                  }
                : null,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async diagnostics(input: unknown) {
        inputRecord(input, [])
        return {
          ok: true,
          deliverySends,
          observationReads,
          counts: {
            snapshots: snapshotReads,
            permissions: permissionReads,
            asks: askReads,
            replies: replyReads,
          },
          evidence: safeEvidence(lastEvidence),
          evidenceMissing: lastEvidence?.kind === "missing" ? lastEvidence.reason : null,
          portAvailable: evidencePortAvailable(),
          runtime: {
            appName: host.runtime.appName,
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
          },
          watch: {
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
            status: watch.status(),
          },
        }
      },
    }

    rpcRegistration = await context.rpc.register(WATCH_DEFINITION, handlers)
    log({
      kind: "setup",
      version: host.runtime.appVersion,
      appName: host.runtime.appName,
      platform: host.runtime.platform,
      arch: host.runtime.arch,
      directory: host.location.directory,
    })

    return async () => {
      watch.beginClosing()
      executor?.beginStopping()
      observer?.dispose()
      await rpcRegistration?.dispose()
      const shutdown = await coordinateWatchShutdown({
        executor,
        observer,
        watch,
        disposeLedger: () => watch.dispose(),
        warn: () => undefined,
        timeoutMs: 5_000,
      })
      log({
        kind: "cleanup",
        outcome: shutdown.outcome,
        reportQuiesced: shutdown.report?.quiesced ?? null,
      })
      if (shutdown.outcome === "retained") void shutdown.cleanup.catch(() => undefined)
    }
}

export default {
  id: "session-peers-watchdog-64-watch-probe",
  setup: (context: Plugin.Context) => setupWatchProbe(context),
} satisfies Plugin.Plugin
