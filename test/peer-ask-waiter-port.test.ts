/**
 * The private peer-ask waiter port: when an ask opens it, what it must not do
 * before opening, and when it may close. These tests use the real askAction and
 * peers tool with fake storage/session adapters, not a host or a model.
 *
 * A plain object can supply this port; the tests do not treat it as identity,
 * authentication or proof that any journal/runner state exists.
 */

import { afterEach, describe, expect, test } from "bun:test"

import type { PeerAskWait } from "../src/host/tools.ts"
import { toolRegistrar } from "../src/host/tools.ts"
import { peersTool, type PeersToolDeps } from "../src/tool.ts"
import { barrier, controllablePort, releaseActive, waiterHarness } from "./fixtures/peer-ask-waiter.ts"

const ASK = { to: "Docs site", message: "Is the API frozen?" }

afterEach(() => {
  releaseActive()
})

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

  test("open rejection is a static error with zero writes, prompts or close", async () => {
    const h = waiterHarness()
    const control = controllablePort()
    control.setOpenError(new Error("SECRET_OPEN_ERROR"))
    const result = await h.invoke(ASK, new AbortController().signal, control.port)

    expect(result.text).toBe("Session peers is not connected.")
    expect(result.details).toMatchObject({ delivered: false, code: "E_NOT_CONNECTED" })
    expect(result.text).not.toContain("SECRET_OPEN_ERROR")
    expect(JSON.stringify(result.details)).not.toContain("SECRET_OPEN_ERROR")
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

    expect(result.text).toBe("Session peers is not connected.")
    expect(h.askWrites).toEqual([])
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

  test("the peers tool passes the private port without exposing it in input or result", async () => {
    interface RegisteredTool {
      readonly input: { readonly properties?: Readonly<Record<string, unknown>> }
      execute(input: unknown, call: unknown): Promise<{ readonly content: unknown[]; readonly metadata: unknown }>
    }
    const h = waiterHarness({ askTimeoutMs: 0 })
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

    const sentinel = "PORT_SECRET_SENTINEL"
    const control = controllablePort()
    const port = Object.assign(control.port, { secret: sentinel }) as PeerAskWait
    const call = {
      sessionID: "ses_aaaa1111",
      signal: new AbortController().signal,
      agent: "build",
      messageID: "msg_fake",
      id: "tool_fake",
      progress: async () => {},
      experimentalPeerAskWait: port,
    }
    const result = await captured.execute({ action: "ask", ...ASK }, call)

    expect(result.metadata).toMatchObject({ code: "E_ASK_TIMEOUT" })
    expect(JSON.stringify(result.metadata)).not.toContain(sentinel)
    expect(JSON.stringify(result.content)).not.toContain(sentinel)
    expect(Object.keys(spec.input.properties ?? {})).not.toContain("experimentalPeerAskWait")
    expect(control.closeCalls()).toBe(1)
  })
})
