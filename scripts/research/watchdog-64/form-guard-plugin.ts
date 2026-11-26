/**
 * Private W10 scaffold plugin for the future `.5` permission+form guard seam.
 *
 * It never prompts, generates, interrupts, steers, grants or reads credentials.
 * The host context is kept alive by the RPC registration; all responses are
 * safe projections and raw host exceptions are never echoed.
 */

import type { Plugin } from "@opencode/plugin"

import {
  decodeCapability,
  FORM_GUARD_CONTRACT_VERSION,
  FORM_GUARD_RPC_ID,
  readReason,
  type FormGuardAdmit,
  type FormGuardBlocked,
  type FormGuardBlockedResponse,
  type FormGuardCapability,
  type FormGuardCreated,
  type FormGuardHello,
  type FormGuardPromote,
  type FormGuardRead,
} from "./form-guard-contract.ts"

interface FormGuardSeam {
  readonly capability: unknown
  createSession: () => Promise<unknown>
  admitGuarded: (input: { readonly sessionID: string; readonly text?: string }) => Promise<unknown>
  promote: (input: { readonly sessionID: string }) => Promise<unknown>
  read: (input: { readonly sessionID: string }) => Promise<unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const integer = (value: unknown, minimum = 0): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : null

const nullableInteger = (value: unknown): number | null | undefined | "invalid" => {
  if (value === null) return null
  if (value === undefined) return undefined
  return integer(value) ?? "invalid"
}

function inputRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error("input must be an object")
  const known = new Set(allowed)
  for (const key of Object.keys(value)) if (!known.has(key)) throw new Error("unexpected input key")
  return value
}

function parseInput(value: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  try {
    return inputRecord(value, allowed)
  } catch {
    return null
  }
}

const blocked = (reason: FormGuardBlocked, capability: FormGuardCapability | null = null): FormGuardBlockedResponse => ({
  ok: false,
  blocked: reason,
  capability,
})

function seamOf(context: Plugin.Context): FormGuardSeam | undefined {
  const experimental = (context as unknown as { experimental?: { permissionWaitGuard?: unknown } }).experimental
  const candidate = experimental?.permissionWaitGuard
  if (!isRecord(candidate)) return undefined
  if (
    typeof candidate["createSession"] !== "function" ||
    typeof candidate["admitGuarded"] !== "function" ||
    typeof candidate["promote"] !== "function" ||
    typeof candidate["read"] !== "function"
  ) {
    return undefined
  }
  return candidate as unknown as FormGuardSeam
}

export async function setupFormGuard(context: Plugin.Context): Promise<() => Promise<void>> {
  const seam = seamOf(context)
  const seamAvailable = seam !== undefined
  const capability = seam === undefined ? null : decodeCapability(seam.capability)
  const guarded = (): FormGuardCapability | null => (seamAvailable ? capability : null)

  const definition = {
    id: FORM_GUARD_RPC_ID,
    methods: {
      hello: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      create: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      read: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      admit: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      promote: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    },
    events: {},
  } as const

  const handlers: {
    hello(input: unknown): Promise<unknown>
    create(input: unknown): Promise<unknown>
    read(input: unknown): Promise<unknown>
    admit(input: unknown): Promise<unknown>
    promote(input: unknown): Promise<unknown>
  } = {
    async hello(input) {
      if (parseInput(input, []) === null) return blocked("invalid-input")
      const hello: FormGuardHello = {
        ok: true,
        rpcID: FORM_GUARD_RPC_ID,
        contractVersion: FORM_GUARD_CONTRACT_VERSION,
        seamAvailable,
        capability: seamAvailable ? capability : null,
      }
      return hello
    },

    async create(input) {
      if (parseInput(input, []) === null) return blocked("invalid-input")
      if (!seamAvailable) return blocked("unsupported")
      try {
        const result = await seam!.createSession()
        if (!isRecord(result)) return blocked("contract-mismatch", guarded())
        const resultCapability = decodeCapability(result["capability"])
        if (resultCapability === null) return blocked("capability-invalid", guarded())
        const status = result["status"]
        if (status !== "created" && status !== "unknown") return blocked("contract-mismatch", resultCapability)
        const sessionID = result["sessionID"] === null ? null : nonEmpty(result["sessionID"])
        if (result["sessionID"] !== null && sessionID === null) return blocked("contract-mismatch", resultCapability)
        if (status === "created" && sessionID === null) return blocked("contract-mismatch", resultCapability)
        const reason = readReason(result["reason"])
        if (reason === null) return blocked("contract-mismatch", resultCapability)
        const created: FormGuardCreated = {
          ok: true,
          capability: resultCapability,
          sessionID,
          status,
          ...(reason === undefined ? {} : { reason }),
        }
        return created
      } catch {
        return blocked("host-error", guarded())
      }
    },

    async read(input) {
      const source = parseInput(input, ["sessionID"])
      const sessionID = source === null ? null : nonEmpty(source["sessionID"])
      if (source === null || sessionID === null) return blocked("invalid-input")
      if (!seamAvailable) return blocked("unsupported")
      try {
        const result = await seam!.read({ sessionID })
        if (!isRecord(result)) return blocked("contract-mismatch", guarded())
        const resultCapability = decodeCapability(result["capability"])
        if (resultCapability === null) return blocked("capability-invalid", guarded())
        if (result["sessionID"] !== sessionID) return blocked("session-mismatch", resultCapability)
        const status = result["status"]
        const guard = result["guard"]
        const permission = result["permission"]
        const form = result["form"]
        const global = result["global"]
        if (status !== "ok" && status !== "unknown") return blocked("contract-mismatch", resultCapability)
        if (guard !== "valid" && guard !== "missing" && guard !== "invalid") {
          return blocked("contract-mismatch", resultCapability)
        }
        if (permission !== "none" && permission !== "pending" && permission !== "unsupported") {
          return blocked("contract-mismatch", resultCapability)
        }
        if (form !== "none" && form !== "pending" && form !== "unsupported") {
          return blocked("contract-mismatch", resultCapability)
        }
        if (global !== "none" && global !== "pending" && global !== "unsupported") {
          return blocked("contract-mismatch", resultCapability)
        }
        const inboxPending = nullableInteger(result["inboxPending"])
        const markers = nullableInteger(result["markers"])
        if (inboxPending === undefined || inboxPending === "invalid" || markers === undefined || markers === "invalid") {
          return blocked("contract-mismatch", resultCapability)
        }
        if (status === "ok" && (inboxPending === null || markers === null)) {
          return blocked("contract-mismatch", resultCapability)
        }
        let guardVersion: number | undefined
        if (result["guardVersion"] !== undefined) {
          const parsed = integer(result["guardVersion"])
          if (parsed === null) return blocked("contract-mismatch", resultCapability)
          guardVersion = parsed
        }
        let permissionOpenCount: number | undefined
        if (result["permissionOpenCount"] !== undefined) {
          const parsed = integer(result["permissionOpenCount"])
          if (parsed === null) return blocked("contract-mismatch", resultCapability)
          permissionOpenCount = parsed
        }
        let generation: number | undefined
        if (result["generation"] !== undefined) {
          const parsed = integer(result["generation"])
          if (parsed === null) return blocked("contract-mismatch", resultCapability)
          generation = parsed
        }
        const reason = readReason(result["reason"])
        if (reason === null) return blocked("contract-mismatch", resultCapability)
        const read: FormGuardRead = {
          ok: true,
          capability: resultCapability,
          sessionID,
          status,
          guard,
          permission,
          form,
          global,
          inboxPending,
          markers,
          ...(guardVersion === undefined ? {} : { guardVersion }),
          ...(permissionOpenCount === undefined ? {} : { permissionOpenCount }),
          ...(generation === undefined ? {} : { generation }),
          ...(reason === undefined ? {} : { reason }),
        }
        return read
      } catch {
        return blocked("host-error", guarded())
      }
    },

    async admit(input) {
      const source = parseInput(input, ["sessionID", "text"])
      const sessionID = source === null ? null : nonEmpty(source["sessionID"])
      if (source === null || sessionID === null) return blocked("invalid-input")
      const text = source["text"]
      if (text !== undefined && (typeof text !== "string" || text.length === 0 || text.length > 256)) {
        return blocked("invalid-input")
      }
      if (!seamAvailable) return blocked("unsupported")
      try {
        const result = await seam!.admitGuarded({ sessionID, ...(text === undefined ? {} : { text }) })
        if (!isRecord(result)) return blocked("contract-mismatch", guarded())
        const resultCapability = decodeCapability(result["capability"])
        if (resultCapability === null) return blocked("capability-invalid", guarded())
        if (result["sessionID"] !== sessionID) return blocked("session-mismatch", resultCapability)
        const status = result["status"]
        if (status !== "admitted" && status !== "blocked" && status !== "unknown") {
          return blocked("contract-mismatch", resultCapability)
        }
        let inboxID: string | undefined
        if (result["inboxID"] !== undefined) {
          const parsed = nonEmpty(result["inboxID"])
          if (parsed === null) return blocked("contract-mismatch", resultCapability)
          inboxID = parsed
        }
        if (status === "admitted" && inboxID === undefined) return blocked("contract-mismatch", resultCapability)
        const reason = readReason(result["reason"])
        if (reason === null) return blocked("contract-mismatch", resultCapability)
        const admitted: FormGuardAdmit = {
          ok: true,
          capability: resultCapability,
          sessionID,
          status,
          ...(inboxID === undefined ? {} : { inboxID }),
          ...(reason === undefined ? {} : { reason }),
        }
        return admitted
      } catch {
        return blocked("host-error", guarded())
      }
    },

    async promote(input) {
      const source = parseInput(input, ["sessionID"])
      const sessionID = source === null ? null : nonEmpty(source["sessionID"])
      if (source === null || sessionID === null) return blocked("invalid-input")
      if (!seamAvailable) return blocked("unsupported")
      try {
        const result = await seam!.promote({ sessionID })
        if (!isRecord(result)) return blocked("contract-mismatch", guarded())
        const resultCapability = decodeCapability(result["capability"])
        if (resultCapability === null) return blocked("capability-invalid", guarded())
        if (result["sessionID"] !== sessionID) return blocked("session-mismatch", resultCapability)
        const status = result["status"]
        if (status !== "delivered" && status !== "blocked" && status !== "unknown") {
          return blocked("contract-mismatch", resultCapability)
        }
        let promoted: number | undefined
        if (result["promoted"] !== undefined) {
          const parsed = integer(result["promoted"])
          if (parsed === null) return blocked("contract-mismatch", resultCapability)
          promoted = parsed
        }
        if (status === "delivered" && promoted === undefined) return blocked("contract-mismatch", resultCapability)
        const reason = readReason(result["reason"])
        if (reason === null) return blocked("contract-mismatch", resultCapability)
        const response: FormGuardPromote = {
          ok: true,
          capability: resultCapability,
          sessionID,
          status,
          ...(promoted === undefined ? {} : { promoted }),
          ...(reason === undefined ? {} : { reason }),
        }
        return response
      } catch {
        return blocked("host-error", guarded())
      }
    },
  }

  const registration = await context.rpc.register(definition, handlers)
  return async () => {
    await registration.dispose()
  }
}

export default {
  id: "session-peers-watchdog-64-form-guard",
  setup: (context: Plugin.Context) => setupFormGuard(context),
} satisfies Plugin.Plugin
