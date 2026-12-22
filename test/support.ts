/**
 * Shared helpers for the fake-host seam tests.
 *
 * Each instance gets its own fake host but shares one storage, the way real
 * locations share the plugin's storage namespace.
 */

import plugin from "../src/index.ts"
import type { Peer } from "../src/domain/types.ts"
import { CALLER_SESSION_ID, fakeHost, type FakeHostOptions } from "./fake-host.ts"
import { fakeStorage, type FakeStorage } from "./fake-storage.ts"

export const ALPHA = { id: "ses_aaaa1111", title: "Payments API" }
export const BETA = { id: "ses_bbbb2222", title: "Docs site" }
export const GAMMA = { id: "ses_cccc3333", title: "Release notes" }

/** Load the plugin into a fake host, as the host would, and keep the unload. */
export async function loaded(options: FakeHostOptions = {}) {
  const host = fakeHost(options)
  const cleanup = await plugin.setup(host.context)
  return {
    host,
    id: options.caller ?? CALLER_SESSION_ID,
    async unload() {
      if (typeof cleanup === "function") await cleanup()
    },
  }
}

export type Instance = Awaited<ReturnType<typeof loaded>>

/** Let the plugin's subscription and the work it started run to a stop. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Wait for something the plugin is doing in the background; fail loudly if it never does. */
export async function waitFor(what: string, condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 400; turn += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

export async function unloadAll(...instances: Instance[]): Promise<void> {
  for (const instance of instances) await instance.unload()
}

/** A record as another instance would have published it. */
export function peerRecord(overrides: Partial<Peer> & { sessionID: string }): Peer {
  return {
    title: "peer session",
    directory: "/work/elsewhere",
    scope: "default",
    instanceID: "instance-other",
    updatedAt: Date.now(),
    ...overrides,
  }
}

/** Every value stored under one prefix, the way another instance would read it. */
export async function stored<T = unknown>(storage: FakeStorage, prefix: string): Promise<T[]> {
  const values: T[] = []
  let after: string | undefined
  for (;;) {
    const page = await storage.scan(after === undefined ? { prefix } : { prefix, after })
    values.push(...page.entries.map((entry) => entry.value as T))
    if (page.next === undefined || page.next === after) return values
    after = page.next
  }
}

export interface TwoLocationsOptions {
  readonly alpha?: FakeHostOptions
  readonly beta?: FakeHostOptions
  /** Options applied to both sides before the per-side options. */
  readonly base?: FakeHostOptions
  readonly alphaLocation?: string
  readonly betaLocation?: string
  /** Whether the caller's own session is announced as created too. */
  readonly emitAlpha?: boolean
}

/** Two locations on one machine, both published so each can address the other. */
export async function twoLocations(options: TwoLocationsOptions = {}) {
  const storage = fakeStorage()
  const alpha = await loaded({
    location: options.alphaLocation ?? "/work/alpha",
    caller: ALPHA.id,
    storage,
    sessions: [ALPHA],
    ...options.base,
    ...options.alpha,
  })
  const beta = await loaded({
    location: options.betaLocation ?? "/work/beta",
    caller: BETA.id,
    storage,
    sessions: [BETA],
    ...options.base,
    ...options.beta,
  })

  if (options.emitAlpha === true) alpha.host.emit("session.created", { sessionID: ALPHA.id })
  beta.host.emit("session.created", { sessionID: BETA.id })
  await settle()
  await alpha.host.call("peers", { action: "list" })
  await beta.host.call("peers", { action: "list" })
  return { alpha, beta, storage }
}

/**
 * Three locations on one machine, each serving one session, all published so
 * each can address the others. A two-second ask timeout keeps a test that
 * leaves a question waiting bounded, and makes the asker notice an answer
 * within a hundred milliseconds rather than a second.
 */
export async function threeDirectories(
  options: { alpha?: FakeHostOptions; beta?: FakeHostOptions; gamma?: FakeHostOptions } = {},
) {
  const storage = fakeStorage()
  const askTimeoutMs = 2_000
  const alpha = await loaded({
    location: "/work/alpha",
    caller: ALPHA.id,
    storage,
    sessions: [ALPHA],
    options: { askTimeoutMs },
    ...options.alpha,
  })
  const beta = await loaded({
    location: "/work/beta",
    caller: BETA.id,
    storage,
    sessions: [BETA],
    options: { askTimeoutMs },
    ...options.beta,
  })
  const gamma = await loaded({
    location: "/work/gamma",
    caller: GAMMA.id,
    storage,
    sessions: [GAMMA],
    options: { askTimeoutMs },
    ...options.gamma,
  })

  const instances = [alpha, beta, gamma]
  for (const instance of instances) instance.host.emit("session.created", { sessionID: instance.id })
  await settle()
  for (const instance of instances) await instance.host.call("peers", { action: "list" })
  return { alpha, beta, gamma, storage }
}
