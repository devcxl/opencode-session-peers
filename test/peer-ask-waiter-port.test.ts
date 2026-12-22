/**
 * The private peer-ask waiter port: pre-interrupt, open, write/delivery,
 * cleanup, close and malformed capability handling. These tests use the real
 * askAction and peers tool with fake storage/session adapters, not a host or a
 * model. A plain object can supply this port; it is not authentication.
 */

import { afterEach, describe, expect, test } from "bun:test"

import type { PeerAskWait } from "../src/host/tools.ts"
import { toolRegistrar } from "../src/host/tools.ts"
import { peersTool, type PeersToolDeps } from "../src/tool.ts"
import {
  barrier,
  controllablePort,
  releaseActive,
  waiterHarness,
  type WaiterHarness,
} from "./fixtures/peer-ask-waiter.ts"

const ASK = { to: "Docs site", message: "Is the API frozen?" }

afterEach(() => {
  releaseActive()
})

interface RegisteredTool {
  readonly input: { readonly properties?: Readonly<Record<string, unknown>> }
  execute(input: unknown, call: unknown): Promise<{ readonly content: unknown[]; readonly metadata: unknown }>
}

/** Register the real peers tool through the real registrar and capture the host shape. */
async function register(h: WaiterHarness): Promise<{ readonly tool: RegisteredTool; readonly input: RegisteredTool["input"] }> {
  const deps: PeersToolDeps = {
    ...h.deps,
    handover: {} as PeersToolDeps["handover"],
    directory: "/work/alpha",
  }
  const spec = peersTool(deps)
  let captured: RegisteredTool | undefined
  const registrar = toolRegistrar({
    transform: async (callback: (editor: unknown) => unknown) => {
      callback({
        add: (tool: unknown) => {
          captured = tool as RegisteredTool
        },
        list: () => [],
        get: () => undefined,
        update: () => {},
        remove: () => {},
      })
    },
  } as never)
  await registrar.register(spec)
  if (captured === undefined) throw new Error("peers tool was not registered")
  return { tool: captured, input: spec.input }
}

function toolCall(
  extra: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal,
): Record<string, unknown> {
  return {
    sessionID: "ses_aaaa1111",
    signal,
    agent: "build",
    messageID: "msg_fake",
    id: "tool_fake",
    progress: async () => {},
    ...extra,
  }
}

describe("private peer-ask waiter port", () => {
  test("does not write or prompt while open is pending; after open asks normally", async () => {
    const h = waiterHarness({ askTimeoutMs: 0 })
    const control = controllablePort({ holdOpen: true })
    const asking = h.invoke(ASK, new AbortController().signal, control.port)

    await control.openStarted
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)

    control.releaseOpen()
    const result = await asking
    expect(result).toMatchObject({ details: { code: "E_ASK_TIMEOUT" } })
    expect(h.askWrites).toHaveLength(1)
    expect(h.prompts).toHaveLength(1)
    expect(control.closeCalls()).toBe(1)
  })

  test("open rejection is a static unavailable error with zero writes, prompts or close", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    control.setOpenError(new Error("SECRET_OPEN_ERROR"))
    const result = await h.invoke(ASK, new AbortController().signal, control.port)

    expect(result.text).toBe(
      "The local ask waiter is unavailable; the question was not sent. Its journal state may be unknown.",
    )
    expect(result.details).toMatchObject({ delivered: false, code: "E_ASK_WAIT_UNAVAILABLE", retryable: false })
    expect(result.text).not.toContain("SECRET_OPEN_ERROR")
    expect(JSON.stringify(result.details)).not.toContain("SECRET_OPEN_ERROR")
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)
  })

  test("pre-aborted turn does not even open the port", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    const controller = new AbortController()
    controller.abort()
    const result = await h.invoke(ASK, controller.signal, control.port)

    expect(result.text).toBe(
      "Your turn was aborted before the question was sent. The local waiter/journal state may be unknown; " +
        "do not infer that it was rolled back.",
    )
    expect(result.details).toMatchObject({ delivered: false, code: "E_ASK_ABORTED_BEFORE_DELIVERY", retryable: false })
    expect(control.openCalls()).toBe(0)
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)
  })

  test("abort during a held open skips record/deliver and attempts close", async () => {
    const h = waiterHarness()
    const control = controllablePort({ holdOpen: true })
    const controller = new AbortController()
    const asking = h.invoke(ASK, controller.signal, control.port)

    await control.openStarted
    controller.abort()
    control.releaseOpen()
    const result = await asking

    expect(result.text).toBe(
      "Your turn was aborted before the question was sent. The local waiter/journal state may be unknown; " +
        "do not infer that it was rolled back.",
    )
    expect(result.details).toMatchObject({ delivered: false, code: "E_ASK_ABORTED_BEFORE_DELIVERY" })
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(1)
  })

  test("open returning null is a static unavailable result with no business write", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    control.setOpenResult(null)
    const result = await h.invoke(ASK, new AbortController().signal, control.port)

    expect(result.text).toBe(
      "The local ask waiter is unavailable; the question was not sent. Its journal state may be unknown.",
    )
    expect(result.details).toMatchObject({ delivered: false, code: "E_ASK_WAIT_UNAVAILABLE" })
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)
  })

  test("a throwing close getter is a static unavailable result and leaks no secret", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    const secret = "SECRET_CLOSE_GETTER"
    control.setOpenResult({
      get close(): () => Promise<void> {
        throw new Error(secret)
      },
    })
    const result = await h.invoke(ASK, new AbortController().signal, control.port)

    expect(result.text).toBe(
      "The local ask waiter is unavailable; the question was not sent. Its journal state may be unknown.",
    )
    expect(result.text).not.toContain(secret)
    expect(JSON.stringify(result.details)).not.toContain(secret)
    expect(h.askWrites).toEqual([])
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)
  })

  test("write is held while aborting after it succeeds; no prompt; cleanup then close", async () => {
    const h = waiterHarness({ askTimeoutMs: 0 })
    h.gates.asksWrite = barrier()
    h.gates.asksRemove = barrier()
    const control = controllablePort()
    const controller = new AbortController()
    const asking = h.invoke(ASK, controller.signal, control.port)

    await h.gates.asksWrite.entered
    expect(h.prompts).toEqual([])
    controller.abort()
    h.gates.asksWrite.open()
    await h.gates.asksRemove.entered
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(0)

    h.gates.asksRemove.open()
    const result = await asking
    expect(result.text).toBe(
      "Your turn was aborted before the question was sent. The local waiter/journal state may be unknown; " +
        "do not infer that it was rolled back.",
    )
    expect(result.details).toMatchObject({ delivered: false, code: "E_ASK_ABORTED_BEFORE_DELIVERY" })
    expect(h.prompts).toEqual([])
    expect(control.closeCalls()).toBe(1)
  })

  test("does not close while the reply-slot read is still pending", async () => {
    const h = waiterHarness()
    h.gates.repliesRead = barrier()
    const control = controllablePort()
    const asking = h.invoke(ASK, new AbortController().signal, control.port)

    await h.gates.repliesRead.entered
    const askID = h.askID()
    expect(askID).toBeDefined()
    expect(control.closeCalls()).toBe(0)

    await h.reply(askID!, "Yes, frozen.")
    expect(control.closeCalls()).toBe(0)
    h.gates.repliesRead.open()
    const result = await asking
    expect(result).toMatchObject({ details: { answered: true } })
    expect(control.closeCalls()).toBe(1)
  })

  test("does not close before reply cleanup removes the ask slot", async () => {
    const h = waiterHarness()
    h.gates.repliesRead = barrier()
    h.gates.asksRemove = barrier()
    const control = controllablePort()
    const asking = h.invoke(ASK, new AbortController().signal, control.port)

    await h.gates.repliesRead.entered
    const askID = h.askID()
    await h.reply(askID!, "Yes, frozen.")
    h.gates.repliesRead.open()

    await h.gates.asksRemove.entered
    expect(control.closeCalls()).toBe(0)
    h.gates.asksRemove.open()
    const result = await asking
    expect(result).toMatchObject({ details: { answered: true } })
    expect(control.closeCalls()).toBe(1)
  })

  test("cancel waits for endWait before close", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    const asking = h.invoke(ASK, new AbortController().signal, control.port)
    await h.waitStarted
    const askID = h.askID()
    expect(askID).toBeDefined()
    h.gates.asksWrite = barrier()
    const live = h.waits.get(askID!)
    expect(live).toBeDefined()
    live!.controller.abort()

    await h.gates.asksWrite.entered
    expect(control.closeCalls()).toBe(0)
    h.gates.asksWrite.open()
    const result = await asking
    expect(result).toMatchObject({ details: { cancelled: true } })
    expect(control.closeCalls()).toBe(1)
  })

  test("turn abort waits for endWait before close", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    const controller = new AbortController()
    const asking = h.invoke(ASK, controller.signal, control.port)
    await h.waitStarted
    expect(h.askID()).toBeDefined()
    h.gates.asksWrite = barrier()
    controller.abort()

    await h.gates.asksWrite.entered
    expect(control.closeCalls()).toBe(0)
    h.gates.asksWrite.open()
    const result = await asking
    expect(result).toMatchObject({ details: { code: "E_ASK_INTERRUPTED" } })
    expect(control.closeCalls()).toBe(1)
  })

  test("timeout closes the port after the wait returns", async () => {
    const h = waiterHarness({ askTimeoutMs: 0 })
    const control = controllablePort()
    const result = await h.invoke(ASK, new AbortController().signal, control.port)
    expect(result).toMatchObject({ details: { code: "E_ASK_TIMEOUT" } })
    expect(control.closeCalls()).toBe(1)
  })

  test("close rejection is a static warning and cannot replace the result", async () => {
    const h = waiterHarness({ askTimeoutMs: 0, warnThrows: true })
    const control = controllablePort()
    control.setCloseError(new Error("SECRET_CLOSE_ERROR"))
    const result = await h.invoke(ASK, new AbortController().signal, control.port)

    expect(result).toMatchObject({ details: { code: "E_ASK_TIMEOUT" } })
    expect(result.text).not.toContain("SECRET_CLOSE_ERROR")
    expect(JSON.stringify(result.details)).not.toContain("SECRET_CLOSE_ERROR")
    expect(h.warnings).toEqual(["Peer ask waiter close failed."])
    expect(control.closeCalls()).toBe(1)
  })

  test("missing port leaves ordinary ask behavior unchanged", async () => {
    const h = waiterHarness({ askTimeoutMs: 0 })
    const result = await h.invoke(ASK, new AbortController().signal)
    expect(result).toMatchObject({ details: { code: "E_ASK_TIMEOUT" } })
    expect(h.askWrites).toHaveLength(1)
    expect(h.prompts).toHaveLength(1)
  })

  test("port open delay resets the ask record's creation time only in port mode", async () => {
    const realNow = Date.now
    let clock = 1_000_000
    Date.now = () => clock
    try {
      const h = waiterHarness({ askTimeoutMs: 1_000 })
      const control = controllablePort({ holdOpen: true })
      const controller = new AbortController()
      const asking = h.invoke(ASK, controller.signal, control.port)
      await control.openStarted
      clock += 100
      const openedAt = clock
      control.releaseOpen()
      await h.promptStarted
      const record = (await h.storage.asks.list())[0]?.value
      expect(record?.createdAt).toBeGreaterThanOrEqual(openedAt)
      expect(record!.expiresAt - record!.createdAt).toBe(1_000)
      controller.abort()
      const result = await asking
      expect(result).toMatchObject({ details: { code: "E_ASK_INTERRUPTED" } })
    } finally {
      Date.now = realNow
    }
  })

  test("tools rejects explicit malformed capabilities, while absent port stays ordinary", async () => {
    const secret = "SECRET_WAITER_GETTER"
    const malformed = [
      toolCall({ experimentalPeerAskWait: null }),
      toolCall({ experimentalPeerAskWait: { open: "not-a-function" } }),
      (() => {
        const call = toolCall()
        Object.defineProperty(call, "experimentalPeerAskWait", {
          get() {
            throw new Error(secret)
          },
        })
        return call
      })(),
    ]

    for (const call of malformed) {
      const h = waiterHarness({ askTimeoutMs: 0 })
      const { tool } = await register(h)
      const result = await tool.execute({ action: "ask", ...ASK }, call)
      expect(result.metadata).toMatchObject({ code: "E_ASK_WAIT_UNAVAILABLE" })
      expect(JSON.stringify(result.metadata)).not.toContain(secret)
      expect(JSON.stringify(result.content)).not.toContain(secret)
      expect(h.askWrites).toEqual([])
      expect(h.prompts).toEqual([])
    }

    const absent = waiterHarness({ askTimeoutMs: 0 })
    const registered = await register(absent)
    const result = await registered.tool.execute({ action: "ask", ...ASK }, toolCall())
    expect(result.metadata).toMatchObject({ code: "E_ASK_TIMEOUT" })
    expect(absent.askWrites).toHaveLength(1)
    expect(absent.prompts).toHaveLength(1)

    // Non-ask actions ignore an invalid capability rather than failing on it.
    const nonAsk = waiterHarness()
    const status = await register(nonAsk)
    const badCall = toolCall({ experimentalPeerAskWait: null })
    const statusResult = await status.tool.execute({ action: "status" }, badCall)
    expect(statusResult.metadata).toMatchObject({ connected: true })
  })

  test("the peers tool passes the private port without exposing it in input or result", async () => {
    const h = waiterHarness({ askTimeoutMs: 0 })
    const { tool, input } = await register(h)
    const sentinel = "PORT_SECRET_SENTINEL"
    const control = controllablePort()
    const port = Object.assign(control.port, { secret: sentinel }) as PeerAskWait
    const result = await tool.execute(
      { action: "ask", ...ASK },
      toolCall({ experimentalPeerAskWait: port }),
    )

    expect(result.metadata).toMatchObject({ code: "E_ASK_TIMEOUT" })
    expect(JSON.stringify(result.metadata)).not.toContain(sentinel)
    expect(JSON.stringify(result.content)).not.toContain(sentinel)
    expect(Object.keys(input.properties ?? {})).not.toContain("experimentalPeerAskWait")
    expect(control.closeCalls()).toBe(1)
  })
})
