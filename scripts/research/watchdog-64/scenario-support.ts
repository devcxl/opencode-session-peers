/**
 * Shared scenario plumbing for the #64 observation probe.
 *
 * These helpers validate projected snapshot/event values, wait for bounded
 * events and close observations. They never prompt and never read the host DB;
 * the external sentinel owns those reads.
 */

import { rmSync } from "node:fs"

import { sleep } from "../../harness/instance.ts"
import type { Checks } from "./checks.ts"
import type { HostApi } from "./host-api.ts"
import type { ProbeRpc } from "./rpc.ts"
import type { JournalSentinel } from "./sentinel.ts"
import {
  CONTRACT_VERSION,
  projectClose,
  projectHello,
  projectRead,
  projectStart,
  type AvailableSnapshotView,
  type CloseView,
  type HelloView,
  type ProbeEventView,
  type ReadView,
  type SnapshotView,
} from "./probe-plugin/protocol.ts"

export interface SessionRegistry {
  baseline?: string
  lifecycle?: string
  journal?: string
}

export interface ScenarioContext {
  readonly api: HostApi
  readonly rpcAt: (directory: string) => ProbeRpc
  readonly checks: Checks
  readonly sentinel: JournalSentinel
  readonly logPath: string
  readonly projectA: string
  readonly projectB: string
  readonly projectC: string
  readonly sessions: SessionRegistry
}

export interface CoreFacts {
  readonly baselineSessionID: string
  readonly barrierSessionID: string
  readonly lifecycleSessionID: string
  readonly boot: string
  readonly incarnation: string
  readonly pid: number
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export const removeDirectory = (path: string): void => rmSync(path, { recursive: true, force: true })

export const idleExecution = {
  state: "idle",
  claimed: false,
  lastBusyAt: null,
  lastIdleAt: null,
  outcome: null,
} as const

export const exactCoverage = { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" } as const

export async function waitHello(
  ctx: ScenarioContext,
  directory: string,
  options?: { readonly notPluginID?: string; readonly timeoutMs?: number },
): Promise<HelloView> {
  const deadline = Date.now() + (options?.timeoutMs ?? 15_000)
  let last = "no answer yet"
  for (;;) {
    try {
      const projected = projectHello(await ctx.rpcAt(directory).call("hello", {}))
      if (!projected.ok) throw new Error(projected.issue.detail)
      const hello = projected.value
      if (options?.notPluginID === undefined || hello.pluginID !== options.notPluginID) return hello
      last = "the previous plugin instance is still registered"
    } catch (error) {
      last = messageOf(error)
    }
    if (Date.now() >= deadline)
      throw new Error(`probe RPC did not answer at ${directory} within the timeout: ${last}`)
    await sleep(200)
  }
}

export async function startObservation(
  ctx: ScenarioContext,
  directory: string,
  sessionID: string,
  mode: "none" | "iterate" | "pre-aborted" | "return-after-first",
): Promise<{ readonly observationID: string; readonly snapshot: SnapshotView; readonly abortedBefore: boolean }> {
  const projected = projectStart(await ctx.rpcAt(directory).call("start", { sessionID, mode }))
  if (!projected.ok) throw new Error(`start projection failed: ${projected.issue.detail}`)
  const start = projected.value
  if (!start.started)
    throw new Error(`observe did not start: ${start.error.tag}${start.error.reason === null ? "" : `: ${start.error.reason}`}`)
  if (!start.snapshot.ok) throw new Error(`snapshot projection failed: ${start.snapshot.issue.detail}`)
  return { observationID: start.observationID, snapshot: start.snapshot.value, abortedBefore: start.abortedBefore }
}

export async function closeObservation(ctx: ScenarioContext, directory: string, observationID: string): Promise<CloseView> {
  const projected = projectClose(await ctx.rpcAt(directory).call("close", { observationID }))
  if (!projected.ok) throw new Error(`close projection failed: ${projected.issue.detail}`)
  return projected.value
}

export function requireAvailable(ctx: ScenarioContext, label: string, snapshot: SnapshotView): AvailableSnapshotView {
  if (snapshot.available !== true) {
    ctx.checks.add(`${label}.available`, false, { reason: snapshot.reason })
    throw new Error(`${label} is unavailable: ${snapshot.reason}`)
  }
  ctx.checks.add(`${label}.available`, true)
  return snapshot
}

export function requireUnavailable(
  ctx: ScenarioContext,
  label: string,
  snapshot: SnapshotView,
  reason: "session-missing" | "cross-location" | "unsupported",
): void {
  if (snapshot.available !== false) {
    ctx.checks.add(`${label}.available`, false, { actual: true, expectedReason: reason })
    throw new Error(`${label} unexpectedly available`)
  }
  ctx.checks.add(`${label}.available`, true)
  ctx.checks.equal(`${label}.reason`, snapshot.reason, reason)
}

export class ObservationReader {
  private after = 0
  private latestView: ReadView | undefined
  readonly events: ProbeEventView[] = []

  constructor(
    private readonly ctx: ScenarioContext,
    private readonly directory: string,
    private readonly observationID: string,
  ) {}

  get latest(): ReadView {
    if (this.latestView === undefined) throw new Error("the observation has not been read")
    return this.latestView
  }

  async poll(): Promise<ReadView> {
    const projected = projectRead(
      await this.ctx.rpcAt(this.directory).call("read", { observationID: this.observationID, after: this.after }),
    )
    if (!projected.ok) throw new Error(`read projection failed: ${projected.issue.detail}`)
    const view = projected.value
    this.after = view.next
    this.events.push(...view.events)
    if (view.count !== this.events.length)
      throw new Error(`probe event count ${view.count} does not match the ${this.events.length} events read`)
    this.latestView = view
    return view
  }

  async waitFor(
    predicate: (event: ProbeEventView) => boolean,
    label: string,
    timeoutMs = 10_000,
  ): Promise<ProbeEventView> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const view = await this.poll()
      const found = this.events.find(predicate)
      if (found !== undefined) return found
      if (view.error !== null)
        throw new Error(`${label}: observation ended with ${view.error.tag}${view.error.reason === null ? "" : `: ${view.error.reason}`}`)
      if (view.done) throw new Error(`${label}: observation ended before the event`)
      if (Date.now() >= deadline) throw new Error(`${label}: timed out after ${timeoutMs} ms`)
      await sleep(100)
    }
  }

  async waitDone(timeoutMs = 5_000): Promise<ReadView> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const view = await this.poll()
      if (view.done || view.error !== null || Date.now() >= deadline) return view
      await sleep(100)
    }
  }

  async waitReturned(timeoutMs = 5_000): Promise<ReadView> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const view = await this.poll()
      if (view.returned || view.error !== null || view.done || Date.now() >= deadline) return view
      await sleep(100)
    }
  }

  async settle(milliseconds = 300): Promise<ReadView> {
    await sleep(milliseconds)
    return await this.poll()
  }
}

export function checkSnapshotContract(ctx: ScenarioContext, label: string, snapshot: AvailableSnapshotView): void {
  ctx.checks.equal(`${label}.contractVersion`, snapshot.contractVersion, CONTRACT_VERSION)
  ctx.checks.add(`${label}.boot`, snapshot.boot.length > 0)
  ctx.checks.add(`${label}.incarnation`, snapshot.incarnation.length > 0)
  ctx.checks.equal(`${label}.cursor.inbox`, snapshot.cursor.inbox, snapshot.inbox.cursor)
  ctx.checks.equal(`${label}.coverage`, snapshot.coverage, exactCoverage)
}

export function journalEvents(events: readonly ProbeEventView[]): readonly ProbeEventView[] {
  return events.filter((event) => event.journal !== null)
}

