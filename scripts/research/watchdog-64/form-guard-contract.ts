/**
 * Safe W10 contract for the future `.5` capability version 2
 * (`participating-permission+form`). Only named safe fields are projected;
 * unknown fields are ignored and never copied. Unknown reasons and malformed
 * statuses are rejected.
 */

export const FORM_GUARD_CONTRACT_VERSION = 2 as const
export const FORM_GUARD_RPC_ID = "session-peers.watchdog-64.form-guard.v1"

export interface FormGuardCapability {
  readonly version: 2
  readonly scope: "participating-permission+form"
  readonly assumption: "participating-writers-assumption"
  readonly productionEligible: false
  readonly researchOnly: true
}

export type FormGuardReason =
  | "not-research-session"
  | "invalid-input"
  | "wait-pending"
  | "guard-unknown"
  | "delivery-blocked"
  | "host-error"
  | "unknown"

export type FormGuardBlocked =
  | "unsupported"
  | "invalid-input"
  | "not-research-session"
  | "capability-invalid"
  | "contract-mismatch"
  | "session-mismatch"
  | "host-error"

export const FORM_GUARD_BLOCKED: ReadonlySet<FormGuardBlocked> = new Set([
  "unsupported",
  "invalid-input",
  "not-research-session",
  "capability-invalid",
  "contract-mismatch",
  "session-mismatch",
  "host-error",
])

const SAFE_REASONS: ReadonlySet<string> = new Set([
  "not-research-session",
  "invalid-input",
  "wait-pending",
  "guard-unknown",
  "delivery-blocked",
  "host-error",
  "unknown",
])

export interface FormGuardHello {
  readonly ok: true
  readonly rpcID: string
  readonly contractVersion: 2
  readonly seamAvailable: boolean
  readonly capability: FormGuardCapability | null
}

export interface FormGuardCreated {
  readonly ok: true
  readonly capability: FormGuardCapability
  readonly sessionID: string | null
  readonly status: "created" | "unknown"
  readonly reason?: FormGuardReason
}

export interface FormGuardRead {
  readonly ok: true
  readonly capability: FormGuardCapability
  readonly sessionID: string
  readonly status: "ok" | "unknown"
  readonly guard: "valid" | "missing" | "invalid"
  readonly permission: "none" | "pending" | "unsupported"
  readonly form: "none" | "pending" | "unsupported"
  readonly global: "none" | "pending" | "unsupported"
  /** Null is unknown, never zero. */
  readonly inboxPending: number | null
  /** Null is unknown, never zero. */
  readonly markers: number | null
  readonly guardVersion?: number
  readonly permissionOpenCount?: number
  readonly generation?: number
  readonly reason?: FormGuardReason
}

export interface FormGuardAdmit {
  readonly ok: true
  readonly capability: FormGuardCapability
  readonly sessionID: string
  readonly status: "admitted" | "blocked" | "unknown"
  readonly inboxID?: string
  readonly reason?: FormGuardReason
}

export interface FormGuardPromote {
  readonly ok: true
  readonly capability: FormGuardCapability
  readonly sessionID: string
  readonly status: "delivered" | "blocked" | "unknown"
  readonly promoted?: number
  readonly reason?: FormGuardReason
}

export interface FormGuardBlockedResponse {
  readonly ok: false
  readonly blocked: FormGuardBlocked
  readonly capability: FormGuardCapability | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const integer = (value: unknown, minimum = 0): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : null

export function decodeCapability(value: unknown): FormGuardCapability | null {
  if (!isRecord(value)) return null
  if (value["version"] !== 2) return null
  if (value["scope"] !== "participating-permission+form") return null
  if (value["assumption"] !== "participating-writers-assumption") return null
  if (value["productionEligible"] !== false) return null
  if (value["researchOnly"] !== true) return null
  return {
    version: 2,
    scope: "participating-permission+form",
    assumption: "participating-writers-assumption",
    productionEligible: false,
    researchOnly: true,
  }
}

export function safeReason(value: unknown): FormGuardReason {
  return typeof value === "string" && SAFE_REASONS.has(value) ? (value as FormGuardReason) : "unknown"
}

function strictReason(value: unknown): FormGuardReason | undefined | null {
  if (value === undefined) return undefined
  return typeof value === "string" && SAFE_REASONS.has(value) ? (value as FormGuardReason) : null
}

export function decodeHello(value: unknown): FormGuardHello | null {
  if (!isRecord(value) || value["ok"] !== true) return null
  if (value["rpcID"] !== FORM_GUARD_RPC_ID) return null
  if (value["contractVersion"] !== FORM_GUARD_CONTRACT_VERSION) return null
  if (typeof value["seamAvailable"] !== "boolean") return null
  const capability = value["capability"] === null ? null : decodeCapability(value["capability"])
  if (value["capability"] !== null && capability === null) return null
  return {
    ok: true,
    rpcID: FORM_GUARD_RPC_ID,
    contractVersion: 2,
    seamAvailable: value["seamAvailable"],
    capability,
  }
}

export function decodeCreated(value: unknown): FormGuardCreated | null {
  if (!isRecord(value) || value["ok"] !== true) return null
  const capability = decodeCapability(value["capability"])
  if (capability === null) return null
  const status = value["status"]
  if (status !== "created" && status !== "unknown") return null
  const sessionID = value["sessionID"] === null ? null : nonEmpty(value["sessionID"])
  if (value["sessionID"] !== null && sessionID === null) return null
  if (status === "created" && sessionID === null) return null
  const reason = strictReason(value["reason"])
  if (reason === null) return null
  return { ok: true, capability, sessionID, status, ...(reason === undefined ? {} : { reason }) }
}

export function decodeRead(value: unknown): FormGuardRead | null {
  if (!isRecord(value) || value["ok"] !== true) return null
  const capability = decodeCapability(value["capability"])
  const sessionID = nonEmpty(value["sessionID"])
  if (capability === null || sessionID === null) return null
  const status = value["status"]
  const guard = value["guard"]
  const permission = value["permission"]
  const form = value["form"]
  const global = value["global"]
  if (status !== "ok" && status !== "unknown") return null
  if (guard !== "valid" && guard !== "missing" && guard !== "invalid") return null
  if (permission !== "none" && permission !== "pending" && permission !== "unsupported") return null
  if (form !== "none" && form !== "pending" && form !== "unsupported") return null
  if (global !== "none" && global !== "pending" && global !== "unsupported") return null
  const inboxPending = value["inboxPending"] === null ? null : integer(value["inboxPending"])
  const markers = value["markers"] === null ? null : integer(value["markers"])
  if (value["inboxPending"] !== null && inboxPending === null) return null
  if (value["markers"] !== null && markers === null) return null
  if (status === "ok" && (inboxPending === null || markers === null)) return null
  if (status === "ok" && (guard !== "valid" || permission === "unsupported" || form === "unsupported" || global !== "none")) {
    return null
  }
  let guardVersion: number | undefined
  if (value["guardVersion"] !== undefined) {
    const parsed = integer(value["guardVersion"])
    if (parsed === null) return null
    guardVersion = parsed
  }
  let permissionOpenCount: number | undefined
  if (value["permissionOpenCount"] !== undefined) {
    const parsed = integer(value["permissionOpenCount"])
    if (parsed === null) return null
    permissionOpenCount = parsed
  }
  let generation: number | undefined
  if (value["generation"] !== undefined) {
    const parsed = integer(value["generation"])
    if (parsed === null) return null
    generation = parsed
  }
  const reason = strictReason(value["reason"])
  if (reason === null) return null
  return {
    ok: true,
    capability,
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
}

export function decodeAdmit(value: unknown): FormGuardAdmit | null {
  if (!isRecord(value) || value["ok"] !== true) return null
  const capability = decodeCapability(value["capability"])
  const sessionID = nonEmpty(value["sessionID"])
  if (capability === null || sessionID === null) return null
  const status = value["status"]
  if (status !== "admitted" && status !== "blocked" && status !== "unknown") return null
  let inboxID: string | undefined
  if (value["inboxID"] !== undefined) {
    const parsed = nonEmpty(value["inboxID"])
    if (parsed === null) return null
    inboxID = parsed
  }
  if (status === "admitted" && inboxID === undefined) return null
  const reason = strictReason(value["reason"])
  if (reason === null) return null
  return {
    ok: true,
    capability,
    sessionID,
    status,
    ...(inboxID === undefined ? {} : { inboxID }),
    ...(reason === undefined ? {} : { reason }),
  }
}

export function decodePromote(value: unknown): FormGuardPromote | null {
  if (!isRecord(value) || value["ok"] !== true) return null
  const capability = decodeCapability(value["capability"])
  const sessionID = nonEmpty(value["sessionID"])
  if (capability === null || sessionID === null) return null
  const status = value["status"]
  if (status !== "delivered" && status !== "blocked" && status !== "unknown") return null
  let promoted: number | undefined
  if (value["promoted"] !== undefined) {
    const parsed = integer(value["promoted"])
    if (parsed === null) return null
    promoted = parsed
  }
  if (status === "delivered" && promoted === undefined) return null
  const reason = strictReason(value["reason"])
  if (reason === null) return null
  return {
    ok: true,
    capability,
    sessionID,
    status,
    ...(promoted === undefined ? {} : { promoted }),
    ...(reason === undefined ? {} : { reason }),
  }
}

export function decodeBlocked(value: unknown): FormGuardBlockedResponse | null {
  if (!isRecord(value) || value["ok"] !== false) return null
  const blocked = value["blocked"]
  if (typeof blocked !== "string" || !FORM_GUARD_BLOCKED.has(blocked as FormGuardBlocked)) return null
  const capability = value["capability"] === null ? null : decodeCapability(value["capability"])
  if (value["capability"] !== null && capability === null) return null
  return { ok: false, blocked: blocked as FormGuardBlocked, capability }
}
