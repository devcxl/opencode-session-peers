/**
 * Controlled project plugin for the #64 read-only observation probe.
 *
 * It runs inside the candidate host and calls the real
 * `ctx.session.observe` that a production plugin would call. It never prompts,
 * never resumes, never reads credentials and never opens the host database.
 *
 * The external harness drives it through a test-only RPC. Every value that
 * leaves this process goes through the metadata allowlists in `protocol.ts`;
 * event payloads, prompt text, tool arguments and form answers are dropped by
 * construction.
 *
 * This is probe tooling, not a production plugin authority.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { sessionObservation } from "../../../../../src/host/observation.ts"
import {
  OBSERVATION_MODES,
  PROBE_RPC_ID,
  projectEvent,
  projectSnapshot,
  type ErrorView,
  type HelloView,
  type ObservationMode,
  type ProbeEventView,
  type Result,
  type SnapshotView,
} from "./protocol.ts"

interface ProbeHandle {
  readonly snapshot: unknown
  readonly events: AsyncIterable<unknown>
  readonly close: () => Promise<void>
}

interface ProbeContext {
  readonly app: {
    readonly version: string
    readonly channel?: string
  }
  readonly location: {
    readonly directory: string
  }
  readonly session: {
    observe(input: { readonly sessionID: string; readonly signal?: AbortSignal }): Promise<ProbeHandle>
  }
  readonly rpc: {
    register(
      definition: unknown,
      handlers: Readonly<Record<string, (input: unknown) => Promise<unknown>>>,
    ): Promise<unknown>
  }
}

interface Observation {
  readonly id: string
  readonly mode: ObservationMode
  readonly sessionID: string
  readonly controller: AbortController
  readonly handle: ProbeHandle
  readonly events: ProbeEventView[]
  done: boolean
  closed: boolean
  returned: boolean
  closeAttempts: number
  error: ErrorView | null
}

const MAX_EVENTS = 512
const MAX_PAGE = 128

interface Identity {
  readonly pluginID: string
  readonly directory: string
  readonly version: string
  readonly channel: string | null
  readonly pid: number
}

type Log = (record: Readonly<Record<string, unknown>>) => void

function appendAt(
  logPath: string | undefined,
  identity: Identity,
  record: Readonly<Record<string, unknown>>,
): void {
  if (logPath === undefined || logPath.length === 0) return
  try {
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
    appendFileSync(
      logPath,
      `${JSON.stringify({ at: Date.now(), pluginID: identity.pluginID, directory: identity.directory, ...record })}\n`,
      { mode: 0o600 },
    )
  } catch {
    // The probe log is evidence, not host state; a failed write must not fail setup.
  }
}

function describe(error: unknown): ErrorView {
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>
    const tag = typeof record["_tag"] === "string" ? record["_tag"] : "Error"
    const reason = typeof record["reason"] === "string" ? record["reason"] : null
    if (reason !== null) return { tag, reason }
    if (typeof record["name"] === "string" && typeof record["message"] === "string")
      return { tag: record["name"], reason: String(record["message"]).slice(0, 240) }
  }
  return { tag: "Error", reason: String(error).slice(0, 240) }
}

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${path} must be an object`)
  return value as Record<string, unknown>
}

function stringField(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} must be a non-empty string`)
  return value
}

function intField(source: Record<string, unknown>, key: string, minimum: number): number {
  const value = source[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    throw new Error(`${key} must be a safe integer >= ${minimum}`)
  return value
}

function modeField(source: Record<string, unknown>): ObservationMode {
  const value = source["mode"]
  for (const mode of OBSERVATION_MODES) if (value === mode) return mode
  throw new Error(`mode must be ${OBSERVATION_MODES.join(" | ")}`)
}

function observationField(source: Record<string, unknown>, observations: Map<string, Observation>): Observation {
  const id = stringField(source, "observationID")
  const observation = observations.get(id)
  if (observation === undefined) throw new Error(`unknown observation ${id}`)
  return observation
}

async function drain(observation: Observation, log: Log): Promise<void> {
  const iterator = observation.handle.events[Symbol.asyncIterator]()
  try {
    for (;;) {
      const step = await iterator.next()
      if (step.done === true) {
        observation.done = true
        return
      }
      const projected = projectEvent(step.value)
      if (!projected.ok) {
        observation.error = { tag: "ProjectionError", reason: projected.issue.detail.slice(0, 240) }
        await iterator.return?.()
        observation.done = true
        return
      }
      if (observation.events.length >= MAX_EVENTS) {
        observation.error = { tag: "ProbeOverflow", reason: `more than ${MAX_EVENTS} events` }
        await iterator.return?.()
        observation.done = true
        return
      }
      observation.events.push(projected.value)
      if (observation.mode === "return-after-first") {
        observation.returned = true
        await iterator.return?.()
        observation.done = true
        return
      }
    }
  } catch (error) {
    observation.error = describe(error)
    observation.done = true
    log({ kind: "observe-error", observationID: observation.id, error: observation.error })
  }
}

async function closeObservation(
  observation: Observation,
  log: Log,
): Promise<{ closed: boolean; already: boolean; error: ErrorView | null }> {
  if (observation.closed) return { closed: true, already: true, error: observation.error }
  observation.closed = true
  observation.closeAttempts++
  let error: ErrorView | null = null
  try {
    await observation.handle.close()
  } catch (cause) {
    error = describe(cause)
    observation.error ??= error
  }
  observation.controller.abort()
  log({ kind: "observe-close", observationID: observation.id, ok: error === null })
  return { closed: true, already: false, error }
}

export default {
  id: "session-peers-watchdog-64-observation-probe",
  async setup(ctx: ProbeContext): Promise<() => Promise<void>> {
    const identity: Identity = {
      pluginID: crypto.randomUUID(),
      directory: ctx.location.directory,
      version: ctx.app.version,
      channel: typeof ctx.app.channel === "string" ? ctx.app.channel : null,
      pid: process.pid,
    }
    const logPath = process.env["WATCH64_PROBE_LOG"]
    const log: Log = (record) => appendAt(logPath, identity, record)
    const observations = new Map<string, Observation>()
    // The real production S1 port, not a research copy. The probe context only
    // carries `observe`; the production module narrows the runtime method.
    const typedObservation = sessionObservation(
      ctx.session as unknown as Parameters<typeof sessionObservation>[0],
    )

    log({ kind: "setup", version: identity.version, channel: identity.channel, pid: identity.pid })

    const definition = {
      id: PROBE_RPC_ID,
      methods: {
        hello: {
          input: { type: "object", properties: {}, additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        start: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        read: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        abort: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        close: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        state: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
        typedRead: {
          input: { type: "object", additionalProperties: true },
          output: { type: "object", additionalProperties: true },
        },
      },
      events: {},
    } as const

    const handlers = {
      async hello(): Promise<HelloView> {
        return {
          pluginID: identity.pluginID,
          version: identity.version,
          channel: identity.channel,
          directory: identity.directory,
          pid: identity.pid,
        }
      },

      async start(input: unknown): Promise<unknown> {
        const source = recordAt(input, "start")
        const sessionID = stringField(source, "sessionID")
        const mode = modeField(source)
        const id = crypto.randomUUID()
        const controller = new AbortController()
        if (mode === "pre-aborted") controller.abort()
        let handle: ProbeHandle
        try {
          handle = await ctx.session.observe({ sessionID, signal: controller.signal })
        } catch (error) {
          const failure = describe(error)
          log({ kind: "observe-start-error", observationID: id, mode, error: failure })
          return { observationID: id, started: false, error: failure }
        }
        const observation: Observation = {
          id,
          mode,
          sessionID,
          controller,
          handle,
          events: [],
          done: false,
          closed: false,
          returned: false,
          closeAttempts: 0,
          error: null,
        }
        observations.set(id, observation)
        const snapshot: Result<SnapshotView> = projectSnapshot(handle.snapshot)
        log({
          kind: "observe-open",
          observationID: id,
          mode,
          sessionID,
          snapshot: snapshot.ok
            ? { available: snapshot.value.available, boot: snapshot.value.boot, incarnation: snapshot.value.incarnation }
            : { projectionIssue: snapshot.issue },
        })
        if (mode === "iterate" || mode === "return-after-first") void drain(observation, log)
        return { observationID: id, started: true, snapshot, abortedBefore: mode === "pre-aborted" }
      },

      async read(input: unknown): Promise<unknown> {
        const source = recordAt(input, "read")
        const observation = observationField(source, observations)
        const after = intField(source, "after", 0)
        const page = observation.events.slice(after, after + MAX_PAGE)
        return {
          events: page,
          next: after + page.length,
          count: observation.events.length,
          done: observation.done,
          closed: observation.closed,
          returned: observation.returned,
          error: observation.error,
        }
      },

      async abort(input: unknown): Promise<unknown> {
        const observation = observationField(recordAt(input, "abort"), observations)
        observation.controller.abort()
        log({ kind: "observe-abort", observationID: observation.id })
        return { aborted: true, observationID: observation.id }
      },

      async close(input: unknown): Promise<unknown> {
        const observation = observationField(recordAt(input, "close"), observations)
        return await closeObservation(observation, log)
      },

      async typedRead(input: unknown): Promise<unknown> {
        const source = recordAt(input, "typedRead")
        const sessionID = stringField(source, "sessionID")
        if (typedObservation === undefined) return { ok: false, reason: "port-missing" }
        try {
          const evidence = await typedObservation.read(sessionID)
          return { ok: true, evidence, diagnostics: typedObservation.diagnostics() }
        } catch {
          // The production port returns typed unknown for expected failures; a
          // thrown read is a bug. Do not forward its error body.
          return { ok: false, reason: "port-read-failed" }
        }
      },

      async state(): Promise<unknown> {
        return {
          pluginID: identity.pluginID,
          version: identity.version,
          channel: identity.channel,
          directory: identity.directory,
          pid: identity.pid,
          typedObservation: typedObservation?.diagnostics() ?? null,
          observations: [...observations.values()].map((observation) => ({
            id: observation.id,
            mode: observation.mode,
            sessionID: observation.sessionID,
            events: observation.events.length,
            done: observation.done,
            closed: observation.closed,
            returned: observation.returned,
            closeAttempts: observation.closeAttempts,
            error: observation.error,
          })),
        }
      },
    }

    await ctx.rpc.register(definition, handlers)

    return async () => {
      let closed = 0
      let failed = 0
      for (const observation of observations.values()) {
        try {
          if (!observation.closed) {
            await closeObservation(observation, log)
            closed++
          }
        } catch {
          failed++
        }
      }
      log({ kind: "cleanup", observations: observations.size, closed, failed })
    }
  },
}
