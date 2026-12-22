/**
 * Offline tests for the W9 guarded-admission contract and private plugin.
 * No host is started and no artifact is executed here.
 */

import { describe, expect, test } from "bun:test"

import type { Plugin } from "@opencode/plugin"

import {
  decodeAdmit,
  decodeBlocked,
  decodeCapability,
  decodeCreated,
  decodeHello,
  decodePromote,
  decodeRead,
  GUARDED_ADMISSION_RPC_ID,
} from "../scripts/research/watchdog/64/guarded-admission-contract.ts"
import { setupGuardedAdmission } from "../scripts/research/watchdog/64/guarded-admission-plugin.ts"

const SECRET = "HARNESS_W9_SECRET"

const capability = {
  version: 1,
  scope: "permission-only",
  assumption: "participating-writers-assumption",
  productionEligible: false,
  researchOnly: true,
} as const

interface Surface {
  readonly handlers: Record<string, (input: unknown) => Promise<unknown>>
  readonly cleanup: () => Promise<void>
}

async function start(seam: Record<string, unknown> | undefined): Promise<Surface> {
  const surfaces: Array<{
    definition: unknown
    handlers: Record<string, (input: unknown) => Promise<unknown>>
  }> = []
  const context = {
    experimental: seam === undefined ? {} : { permissionWaitGuard: seam },
    rpc: {
      register: async (definition: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        surfaces.push({ definition, handlers })
        return { dispose: async () => undefined }
      },
    },
  } as unknown as Plugin.Context
  const cleanup = await setupGuardedAdmission(context)
  const surface = surfaces[0]
  if (surface === undefined) throw new Error("no RPC surface")
  return { handlers: surface.handlers, cleanup }
}

function fakeSeam(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capability,
    createSession: async () => ({
      capability,
      sessionID: "ses_w9",
      status: "created",
    }),
    admitGuarded: async () => ({
      capability,
      sessionID: "ses_w9",
      status: "admitted",
      inboxID: "msg_w9",
    }),
    promote: async () => ({
      capability,
      sessionID: "ses_w9",
      status: "delivered",
      promoted: 1,
    }),
    read: async () => ({
      capability,
      sessionID: "ses_w9",
      status: "ok",
      guard: "valid",
      permission: "none",
      inboxPending: 0,
      markers: 0,
      guardVersion: 1,
      permissionOpenCount: 0,
      generation: 0,
    }),
    ...overrides,
  }
}

describe("the W9 safe contract", () => {
  test("accepts only the exact research-only capability", () => {
    expect(decodeCapability(capability)).toEqual(capability)
    for (const value of [
      null,
      {},
      { ...capability, version: 2 },
      { ...capability, scope: "whole-host" },
      { ...capability, assumption: "trusted" },
      { ...capability, productionEligible: true },
      { ...capability, researchOnly: false },
    ]) {
      expect(decodeCapability(value)).toBeNull()
    }
  })

  test("decodes a safe hello and rejects a secret-bearing shape", () => {
    const hello = decodeHello({
      ok: true,
      rpcID: GUARDED_ADMISSION_RPC_ID,
      contractVersion: 1,
      seamAvailable: true,
      capability,
      message: SECRET,
    })
    expect(hello).toMatchObject({ seamAvailable: true, capability })
    expect(JSON.stringify(hello)).not.toContain(SECRET)
    expect(decodeHello({ ok: true, rpcID: "other", contractVersion: 1, seamAvailable: true, capability })).toBeNull()
  })

  test("read decoding accepts only safe status/count fields and never copies extras", () => {
    const value = {
      ok: true,
      capability,
      sessionID: "ses_w9",
      status: "ok",
      guard: "valid",
      permission: "pending",
      inboxPending: 1,
      markers: 1,
      guardVersion: 1,
      permissionOpenCount: 1,
      generation: 2,
      reason: "permission-pending",
      message: SECRET,
      exception: SECRET,
    }
    const read = decodeRead(value)
    expect(read).toMatchObject({
      status: "ok",
      guard: "valid",
      permission: "pending",
      inboxPending: 1,
      markers: 1,
      guardVersion: 1,
      permissionOpenCount: 1,
      generation: 2,
      reason: "permission-pending",
    })
    expect(JSON.stringify(read)).not.toContain(SECRET)
    expect(decodeRead({ ...value, inboxPending: -1 })).toBeNull()
    expect(decodeRead({ ...value, permission: "clear" })).toBeNull()
    expect(decodeRead({ ...value, reason: SECRET })).toBeNull()
    expect(decodeRead({ ...value, capability: { ...capability, productionEligible: true } })).toBeNull()
  })

  test("created, admitted, promoted and blocked decoders are strict", () => {
    const created = decodeCreated({ ok: true, capability, sessionID: "ses_w9", status: "created", extra: SECRET })
    expect(created).toMatchObject({ status: "created", sessionID: "ses_w9" })
    expect(JSON.stringify(created)).not.toContain(SECRET)
    expect(decodeCreated({ ok: true, capability, sessionID: null, status: "created" })).toBeNull()

    expect(
      decodeAdmit({ ok: true, capability, sessionID: "ses_w9", status: "admitted", inboxID: "msg_w9" }),
    ).toMatchObject({ status: "admitted", inboxID: "msg_w9" })
    expect(decodeAdmit({ ok: true, capability, sessionID: "ses_w9", status: "admitted" })).toBeNull()
    expect(
      decodeAdmit({ ok: true, capability, sessionID: "ses_w9", status: "blocked", reason: "permission-pending" }),
    ).toMatchObject({ status: "blocked", reason: "permission-pending" })

    expect(
      decodePromote({ ok: true, capability, sessionID: "ses_w9", status: "delivered", promoted: 0 }),
    ).toMatchObject({ status: "delivered", promoted: 0 })
    expect(decodePromote({ ok: true, capability, sessionID: "ses_w9", status: "delivered" })).toBeNull()

    expect(decodeBlocked({ ok: false, blocked: "unsupported", capability: null })).toEqual({
      ok: false,
      blocked: "unsupported",
      capability: null,
    })
    expect(decodeBlocked({ ok: false, blocked: SECRET, capability: null })).toBeNull()
  })
})

describe("the private guarded-admission plugin", () => {
  test("hello reports the seam and capabilities without side effects", async () => {
    const surface = await start(fakeSeam())
    try {
      expect(await surface.handlers.hello!({})).toEqual({
        ok: true,
        rpcID: GUARDED_ADMISSION_RPC_ID,
        contractVersion: 1,
        seamAvailable: true,
        capability,
      })
    } finally {
      await surface.cleanup()
    }
  })

  test("missing seam answers unsupported for every operation", async () => {
    const surface = await start(undefined)
    try {
      expect(await surface.handlers.hello!({})).toMatchObject({ ok: true, seamAvailable: false, capability: null })
      for (const [method, input] of [
        ["create", {}],
        ["read", { sessionID: "ses_w9" }],
        ["admit", { sessionID: "ses_w9", text: "hello" }],
        ["promote", { sessionID: "ses_w9" }],
      ] as const) {
        expect(await surface.handlers[method]!(input)).toEqual({
          ok: false,
          blocked: "unsupported",
          capability: null,
        })
      }
    } finally {
      await surface.cleanup()
    }
  })

  test("a malformed capability is reported as blocked, without echoing host text", async () => {
    const surface = await start(
      fakeSeam({
        capability: { ...capability, productionEligible: true, message: SECRET },
        createSession: async () => ({
          capability: { ...capability, productionEligible: true, message: SECRET },
          sessionID: "ses_w9",
          status: "created",
        }),
      }),
    )
    try {
      expect(await surface.handlers.hello!({})).toEqual({
        ok: true,
        rpcID: GUARDED_ADMISSION_RPC_ID,
        contractVersion: 1,
        seamAvailable: true,
        capability: null,
      })
      const created = await surface.handlers.create!({})
      expect(created).toMatchObject({ ok: false, blocked: "capability-invalid" })
      expect(JSON.stringify(created)).not.toContain(SECRET)
    } finally {
      await surface.cleanup()
    }
  })

  test("host errors and session mismatches are fixed blocks, not raw exceptions", async () => {
    const surface = await start(
      fakeSeam({
        read: async () => {
          throw new Error(SECRET)
        },
        admitGuarded: async () => ({
          capability,
          sessionID: "ses_other",
          status: "admitted",
          inboxID: "msg_w9",
        }),
        promote: async () => ({
          capability,
          sessionID: "ses_w9",
          status: "delivered",
          promoted: 0,
        }),
      }),
    )
    try {
      expect(await surface.handlers.read!({ sessionID: "ses_w9" })).toEqual({
        ok: false,
        blocked: "host-error",
        capability,
      })
      expect(await surface.handlers.admit!({ sessionID: "ses_w9", text: "hello" })).toEqual({
        ok: false,
        blocked: "session-mismatch",
        capability,
      })
      expect(await surface.handlers.promote!({ sessionID: "ses_w9" })).toMatchObject({
        ok: true,
        status: "delivered",
        promoted: 0,
      })
    } finally {
      await surface.cleanup()
    }
  })

  test("unknown reasons are mapped to unknown and text is never echoed", async () => {
    const surface = await start(
      fakeSeam({
        admitGuarded: async () => ({
          capability,
          sessionID: "ses_w9",
          status: "blocked",
          reason: SECRET,
          text: SECRET,
        }),
      }),
    )
    try {
      const result = await surface.handlers.admit!({ sessionID: "ses_w9", text: SECRET })
      expect(result).toMatchObject({ ok: true, status: "blocked", reason: "unknown" })
      expect(JSON.stringify(result)).not.toContain(SECRET)
    } finally {
      await surface.cleanup()
    }
  })

  test("input allowlists reject extra keys and overlong text", async () => {
    const surface = await start(fakeSeam())
    try {
      expect(await surface.handlers.read!({ sessionID: "ses_w9", extra: true })).toEqual({
        ok: false,
        blocked: "invalid-input",
        capability: null,
      })
      expect(await surface.handlers.admit!({ sessionID: "ses_w9", text: "x".repeat(257) })).toEqual({
        ok: false,
        blocked: "invalid-input",
        capability: null,
      })
    } finally {
      await surface.cleanup()
    }
  })
})
