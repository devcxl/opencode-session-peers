/**
 * A controlled peer-ask harness for the private waiter port.
 *
 * It exercises the real `askAction` and `peersTool` with fake storage/session
 * adapters, but never a host, model or credential. Gates are Deferred-style
 * promises so tests can prove ordering without sleeps.
 */

import type { Config } from "../../src/config.ts"
import { DEFAULT_CONFIG } from "../../src/config.ts"
import { askAction, type AskDeps } from "../../src/actions/ask.ts"
import type { ActionResult, Peer } from "../../src/domain/types.ts"
import type { PeerAskWait, PeerAskWaitHandle } from "../../src/host/tools.ts"
import type { PromptRequest, SessionLookup, SessionRecord } from "../../src/host/session.ts"
import type { PluginStorage } from "../../src/host/storage.ts"
import type { Roster } from "../../src/peers/roster.ts"
import { fakePluginStorage, fakeStorage, type FakeStorage } from "../fake-storage.ts"

const active: Array<{ releaseAll(): void }> = []

/** Releases every harness/port created by the current test (used from afterEach). */
export function releaseActive(): void {
  for (const item of active) item.releaseAll()
  active.length = 0
}

export interface Barrier {
  readonly entered: Promise<void>
  readonly release: Promise<void>
  arrive(): void
  open(): void
}

export function barrier(): Barrier {
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => (enter = resolve))
  const released = new Promise<void>((resolve) => (release = resolve))
  return {
    entered,
    release: released,
    arrive: () => enter(),
    open: () => release(),
  }
}

export interface StorageGates {
  asksWrite?: Barrier
  asksRemove?: Barrier
  repliesRead?: Barrier
  repliesRemove?: Barrier
}

export interface WaiterHarness {
  readonly deps: AskDeps
  readonly storage: PluginStorage
  readonly raw: FakeStorage
  readonly waits: AskDeps["waits"]
  readonly prompts: PromptRequest[]
  readonly warnings: string[]
  readonly askWrites: string[]
  readonly promptStarted: Promise<void>
  readonly waitStarted: Promise<void>
  readonly gates: StorageGates
  promptBarrier?: Barrier
  invoke(input: unknown, signal: AbortSignal, port?: PeerAskWait): Promise<ActionResult>
  askID(): string | undefined
  reply(askID: string, text: string): Promise<void>
  /** Failure cleanup: release every gate and abort every local wait. */
  releaseAll(): void
}

const CALLER = "ses_aaaa1111"
const TARGET = "ses_bbbb2222"

const callerPeer: Peer = {
  sessionID: CALLER,
  title: "Payments API",
  directory: "/work/alpha",
  scope: "default",
  inboundTrigger: "always",
  busyDelivery: "queue",
  instanceID: "inst_caller",
  updatedAt: Date.now(),
}

const targetPeer: Peer = {
  sessionID: TARGET,
  title: "Docs site",
  directory: "/work/beta",
  scope: "default",
  inboundTrigger: "always",
  busyDelivery: "queue",
  instanceID: "inst_target",
  updatedAt: Date.now(),
}

function record(): SessionRecord {
  return {
    id: TARGET,
    title: "Docs site",
    directory: "/work/beta",
    projectID: "prj",
  }
}

export function waiterHarness(
  options: {
    readonly askTimeoutMs?: number
    readonly warnThrows?: boolean
    readonly disabled?: boolean
  } = {},
): WaiterHarness {
  const raw = fakeStorage()
  const base = fakePluginStorage(raw)
  const waits: AskDeps["waits"] = new Map()
  const waitSet = barrier()
  const originalSet = waits.set.bind(waits)
  waits.set = (key, value) => {
    const result = originalSet(key, value)
    waitSet.arrive()
    return result
  }
  const prompts: PromptRequest[] = []
  const warnings: string[] = []
  const askWrites: string[] = []
  const prompt = barrier()
  const gates: StorageGates = {}
  const askStore: PluginStorage["asks"] = {
    async read(id) {
      return base.asks.read(id)
    },
    async list() {
      return base.asks.list()
    },
    async write(id, value) {
      gates.asksWrite?.arrive()
      await gates.asksWrite?.release
      askWrites.push(id)
      await base.asks.write(id, value)
    },
    async remove(id) {
      gates.asksRemove?.arrive()
      await gates.asksRemove?.release
      await base.asks.remove(id)
    },
  }
  const replies: PluginStorage["replies"] = {
    async read(id) {
      gates.repliesRead?.arrive()
      await gates.repliesRead?.release
      return base.replies.read(id)
    },
    async write(id, value) {
      await base.replies.write(id, value)
    },
    async remove(id) {
      gates.repliesRemove?.arrive()
      await gates.repliesRemove?.release
      await base.replies.remove(id)
    },
    async list() {
      return base.replies.list()
    },
  }
  const storage: PluginStorage = { peers: base.peers, asks: askStore, replies }
  const config: Config = { ...DEFAULT_CONFIG, askTimeoutMs: options.askTimeoutMs ?? 2_000, replyHint: true }
  const sessions: SessionLookup = {
    get: async () => record(),
    prompt: async (request) => {
      prompts.push(request)
      prompt.arrive()
      await harness.promptBarrier?.release
    },
    toolCalls: async () => [],
  }
  const roster: Roster = {
    publish: async (sessionID) => (sessionID === CALLER ? callerPeer : targetPeer),
    report: async () => ({ peers: [callerPeer, targetPeer], quietInScope: 0, liveInOtherScopes: 0 }),
    scopeOf: async () => config.scope,
    setScope: async () => undefined,
    observe: () => {},
    dispose: async () => {},
  }
  const warn = (message: string) => {
    warnings.push(message)
    if (options.warnThrows) throw new Error("warn throw")
  }
  const deps: AskDeps = {
    config,
    sessions,
    storage,
    ...(options.disabled === true ? {} : { roster }),
    warn,
    waits,
  }
  const harness: WaiterHarness = {
    deps,
    storage,
    raw,
    waits,
    prompts,
    warnings,
    askWrites,
    promptStarted: prompt.entered,
    waitStarted: waitSet.entered,
    gates,
    async invoke(input, signal, port) {
      return askAction(deps, { sessionID: CALLER, signal, ...(port === undefined ? {} : { peerAskWait: port }) }, input)
    },
    askID: () => askWrites.at(-1),
    reply: (askID, text) => storage.replies.write(askID, { askID, fromSessionID: TARGET, fromTitle: "Docs site", text }),
    releaseAll() {
      gates.asksWrite?.open()
      gates.asksRemove?.open()
      gates.repliesRead?.open()
      gates.repliesRemove?.open()
      harness.promptBarrier?.open()
      for (const item of waits.values()) item.controller.abort()
      waits.clear()
    },
  }
  active.push(harness)
  return harness
}

export interface PortControl {
  readonly port: PeerAskWait
  readonly openStarted: Promise<void>
  readonly closeStarted: Promise<void>
  openCalls(): number
  closeCalls(): number
  releaseOpen(): void
  releaseClose(): void
  setOpenError(error: unknown): void
  setOpenResult(value: unknown): void
  setCloseError(error: unknown): void
  releaseAll(): void
}

export function controllablePort(
  options: { readonly holdOpen?: boolean; readonly holdClose?: boolean } = {},
): PortControl {
  const open = barrier()
  const close = barrier()
  if (options.holdOpen !== true) open.open()
  if (options.holdClose !== true) close.open()
  let openError: unknown
  let openResult: { readonly value: unknown } | undefined
  let closeError: unknown
  let opens = 0
  let closes = 0
  const port: PeerAskWait = {
    async open(): Promise<PeerAskWaitHandle> {
      opens += 1
      open.arrive()
      await open.release
      if (openError !== undefined) throw openError
      if (openResult !== undefined) return openResult.value as PeerAskWaitHandle
      return {
        async close(): Promise<void> {
          closes += 1
          close.arrive()
          await close.release
          if (closeError !== undefined) throw closeError
        },
      }
    },
  }
  const control: PortControl = {
    port,
    openStarted: open.entered,
    closeStarted: close.entered,
    openCalls: () => opens,
    closeCalls: () => closes,
    releaseOpen: open.open,
    releaseClose: close.open,
    setOpenError: (error) => {
      openError = error
    },
    setOpenResult: (value) => {
      openResult = { value }
    },
    setCloseError: (error) => {
      closeError = error
    },
    releaseAll: () => {
      open.open()
      close.open()
    },
  }
  active.push(control)
  return control
}
