/**
 * Offline W10 contract/plugin tests for the future `.5` permission+form seam.
 * No host is started.
 */

import { describe, expect, test } from "bun:test"

import type { Plugin } from "@opencode/plugin"

import {
  decodeAdmit,
  decodeBlocked,
  decodeCapability,
  decodeCreated,
  decodePromote,
  decodeRead,
  FORM_GUARD_RPC_ID,
  type FormGuardCapability,
} from "../scripts/research/watchdog/64/form-guard-contract.ts"
import { setupFormGuard } from "../scripts/research/watchdog/64/form-guard-plugin.ts"

const SECRET = "HARNESS_W10_SECRET"

const capability: FormGuardCapability = {
  version: 2,
  scope: "participating-permission+form",
  assumption: "participating-writers-assumption",
  productionEligible: false,
  researchOnly: true,
}

async function start(seam: Record<string, unknown> | undefined): Promise<{
  readonly handlers: Record<string, (input: unknown) => Promise<unknown>>
  readonly cleanup: () => Promise<void>
}> {
  const surfaces: Array<{ handlers: Record<string, (input: unknown) => Promise<unknown>> }> = []
  const context = {
    experimental: seam === undefined ? {} : { permissionWaitGuard: seam },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        surfaces.push({ handlers })
        return { dispose: async () => undefined }
      },
    },
  } as unknown as Plugin.Context
  const cleanup = await setupFormGuard(context)
  const surface = surfaces[0]
  if (surface === undefined) throw new Error("no RPC surface")
  return { handlers: surface.handlers, cleanup }
}

const readValue = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  capability,
  sessionID: "ses_w10",
  status: "ok",
  guard: "valid",
  permission: "none",
  form: "none",
  global: "none",
  inboxPending: 0,
  markers: 0,
  guardVersion: 2,
  permissionOpenCount: 0,
  generation: 0,
  ...overrides,
})

function fakeSeam(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capability,
    createSession: async () => ({ capability, sessionID: "ses_w10", status: "created" }),
    admitGuarded: async () => ({ capability, sessionID: "ses_w10", status: "admitted", inboxID: "msg_w10" }),
    promote: async () => ({ capability, sessionID: "ses_w10", status: "delivered", promoted: 1 }),
    read: async () => readValue(),
    ...overrides,
  }
}

describe("the W10 safe contract", () => {
  test("accepts only the version-2 permission+form capability", () => {
    expect(decodeCapability(capability)).toEqual(capability)
    for (const value of [
      null,
      {},
      { ...capability, version: 1 },
      { ...capability, scope: "permission-only" },
      { ...capability, assumption: "trusted" },
      { ...capability, productionEligible: true },
      { ...capability, researchOnly: false },
    ]) {
      expect(decodeCapability(value)).toBeNull()
    }
  })

  test("read keeps nullable counts and rejects ok-with-null or unsupported-ok", () => {
    const pending = decodeRead({
      ok: true,
      ...readValue({ status: "unknown", permission: "pending", form: "pending", inboxPending: null, markers: null }),
    })
    expect(pending).toMatchObject({ status: "unknown", form: "pending", inboxPending: null, markers: null })

    expect(decodeRead({ ok: true, ...readValue({ inboxPending: null }) })).toBeNull()
    expect(decodeRead({ ok: true, ...readValue({ markers: null }) })).toBeNull()
    expect(decodeRead({ ok: true, ...readValue({ status: "ok", permission: "unsupported" }) })).toBeNull()
    expect(decodeRead({ ok: true, ...readValue({ status: "ok", global: "pending" }) })).toBeNull()
    expect(decodeRead({ ok: true, ...readValue({ status: "ok", reason: SECRET }) })).toBeNull()
  })

  test("created/admitted/promoted/blocked decoders stay strict and do not copy extras", () => {
    const created = decodeCreated({ ok: true, capability, sessionID: "ses_w10", status: "created", extra: SECRET })
    expect(created).toMatchObject({ status: "created", sessionID: "ses_w10" })
    expect(JSON.stringify(created)).not.toContain(SECRET)

    expect(
      decodeAdmit({ ok: true, capability, sessionID: "ses_w10", status: "blocked", reason: "wait-pending" }),
    ).toMatchObject({ status: "blocked", reason: "wait-pending" })
    expect(decodeAdmit({ ok: true, capability, sessionID: "ses_w10", status: "admitted" })).toBeNull()
    expect(
      decodeAdmit({ ok: true, capability, sessionID: "ses_w10", status: "blocked", reason: SECRET }),
    ).toBeNull()

    expect(
      decodePromote({ ok: true, capability, sessionID: "ses_w10", status: "delivered", promoted: 0 }),
    ).toMatchObject({ promoted: 0 })
    expect(decodePromote({ ok: true, capability, sessionID: "ses_w10", status: "delivered" })).toBeNull()
    expect(decodeBlocked({ ok: false, blocked: "unsupported", capability: null })).toEqual({
      ok: false,
      blocked: "unsupported",
      capability: null,
    })
    expect(decodeBlocked({ ok: false, blocked: SECRET, capability: null })).toBeNull()
  })
})

describe("the W10 private form-guard plugin scaffold", () => {
  test("hello reports the version-2 seam without side effects", async () => {
    const surface = await start(fakeSeam())
    try {
      expect(await surface.handlers.hello!({})).toEqual({
        ok: true,
        rpcID: FORM_GUARD_RPC_ID,
        contractVersion: 2,
        seamAvailable: true,
        capability,
      })
    } finally {
      await surface.cleanup()
    }
  })

  test("missing seam is unsupported for every operation", async () => {
    const surface = await start(undefined)
    try {
      expect(await surface.handlers.hello!({})).toMatchObject({ seamAvailable: false, capability: null })
      for (const [method, input] of [
        ["create", {}],
        ["read", { sessionID: "ses_w10" }],
        ["admit", { sessionID: "ses_w10", text: "hello" }],
        ["promote", { sessionID: "ses_w10" }],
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

  test("wrong capability, wrong session and host errors are fixed blocks", async () => {
    const wrongCapability = { ...capability, version: 1 }
    const surface = await start(
      fakeSeam({
        capability: wrongCapability,
        read: async () => readValue({ capability: wrongCapability }),
        admitGuarded: async () => ({ capability, sessionID: "ses_other", status: "admitted", inboxID: "msg_w10" }),
        promote: async () => {
          throw new Error(SECRET)
        },
      }),
    )
    try {
      expect(await surface.handlers.hello!({})).toMatchObject({ capability: null })
      const read = await surface.handlers.read!({ sessionID: "ses_w10" })
      expect(read).toMatchObject({ ok: false, blocked: "capability-invalid" })
      expect(JSON.stringify(read)).not.toContain(SECRET)
      expect(await surface.handlers.admit!({ sessionID: "ses_w10", text: "hello" })).toEqual({
        ok: false,
        blocked: "session-mismatch",
        capability,
      })
      expect(await surface.handlers.promote!({ sessionID: "ses_w10" })).toEqual({
        ok: false,
        blocked: "host-error",
        capability: null,
      })
    } finally {
      await surface.cleanup()
    }
  })

  test("nullable counts are preserved and malformed read fields are contract-mismatch", async () => {
    const surface = await start(
      fakeSeam({
        read: async () => readValue({ status: "unknown", form: "pending", inboxPending: null, markers: null }),
      }),
    )
    try {
      expect(await surface.handlers.read!({ sessionID: "ses_w10" })).toMatchObject({
        ok: true,
        status: "unknown",
        form: "pending",
        inboxPending: null,
        markers: null,
      })
      const malformed = await start(
        fakeSeam({ read: async () => readValue({ status: "ok", inboxPending: null }) }),
      )
      try {
        expect(await malformed.handlers.read!({ sessionID: "ses_w10" })).toMatchObject({
          ok: false,
          blocked: "contract-mismatch",
        })
      } finally {
        await malformed.cleanup()
      }
    } finally {
      await surface.cleanup()
    }
  })

  test("malformed nullable counts and unknown reasons are contract-mismatch", async () => {
    for (const malformed of [
      readValue({ status: "unknown", inboxPending: "0" }),
      readValue({ status: "unknown", markers: -1 }),
      readValue({ status: "unknown", markers: "1" }),
    ]) {
      const surface = await start(fakeSeam({ read: async () => malformed }))
      try {
        expect(await surface.handlers.read!({ sessionID: "ses_w10" })).toMatchObject({
          ok: false,
          blocked: "contract-mismatch",
        })
      } finally {
        await surface.cleanup()
      }
    }

    const badReason = await start(
      fakeSeam({
        admitGuarded: async () => ({
          capability,
          sessionID: "ses_w10",
          status: "blocked",
          reason: SECRET,
        }),
      }),
    )
    try {
      expect(await badReason.handlers.admit!({ sessionID: "ses_w10", text: "hello" })).toMatchObject({
        ok: false,
        blocked: "contract-mismatch",
      })
    } finally {
      await badReason.cleanup()
    }
  })

  test("input allowlists reject extra keys and overlong text", async () => {
    const surface = await start(fakeSeam())
    try {
      expect(await surface.handlers.read!({ sessionID: "ses_w10", extra: true })).toEqual({
        ok: false,
        blocked: "invalid-input",
        capability: null,
      })
      expect(await surface.handlers.admit!({ sessionID: "ses_w10", text: "x".repeat(257) })).toEqual({
        ok: false,
        blocked: "invalid-input",
        capability: null,
      })
    } finally {
      await surface.cleanup()
    }
  })
})
