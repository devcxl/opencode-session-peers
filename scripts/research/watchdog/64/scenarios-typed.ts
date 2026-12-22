/**
 * The `typed` scenario: drive the real S1 host port on the candidate host.
 *
 * The probe plugin imports the committed `src/host/observation.ts` module and
 * exposes only its typed evidence and diagnostics over a private RPC. This
 * scenario does not re-decode a raw snapshot and does not use the research
 * decoder. It creates only isolated scratch sessions, admits no user prompt and
 * never touches the event stream.
 */

import { randomUUID } from "node:crypto"

import type {
  SessionObservationDiagnostics,
  SessionObservationEvidence,
} from "../../../../src/host/observation.ts"
import { waitHello, type ScenarioContext } from "./scenario-support.ts"

type TypedRead =
  | {
      readonly ok: true
      readonly evidence: SessionObservationEvidence
      readonly diagnostics: SessionObservationDiagnostics
    }
  | { readonly ok: false; readonly reason: string }

const QUARANTINE_REASONS = ["too-many-active", "open-timeout", "close-timeout", "close-failed"] as const

function isQuarantine(value: unknown): value is (typeof QUARANTINE_REASONS)[number] | null {
  return value === null || QUARANTINE_REASONS.some((reason) => reason === value)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function intField(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`typed diagnostics.${key} is not a non-negative safe integer`)
  return value
}

async function readTyped(ctx: ScenarioContext, directory: string, sessionID: string): Promise<TypedRead> {
  const raw = await ctx.rpcAt(directory).call("typedRead", { sessionID })
  if (!isRecord(raw)) throw new Error("typedRead returned a non-object envelope")
  if (raw["ok"] === false) {
    const reason = raw["reason"]
    return { ok: false, reason: typeof reason === "string" ? reason : "unknown" }
  }
  if (raw["ok"] !== true) throw new Error("typedRead envelope has no ok boolean")
  const evidence = raw["evidence"]
  const diagnostics = raw["diagnostics"]
  if (!isRecord(evidence) || !isRecord(diagnostics))
    throw new Error("typedRead returned no typed evidence/diagnostics")
  const kind = evidence["kind"]
  if (kind !== "available" && kind !== "unavailable" && kind !== "unknown")
    throw new Error("typedRead evidence has an unknown kind")
  const quarantined = diagnostics["quarantined"]
  if (!isQuarantine(quarantined))
    throw new Error("typed diagnostics.quarantined is not a known reason")
  return {
    ok: true,
    // The production module is the decoder. This cast only crosses the private
    // RPC JSON boundary after the envelope/kind guard.
    evidence: evidence as unknown as SessionObservationEvidence,
    diagnostics: {
      pending: intField(diagnostics, "pending"),
      active: intField(diagnostics, "active"),
      opens: intField(diagnostics, "opens"),
      closes: intField(diagnostics, "closes"),
      quarantined,
    },
  }
}

function available(ctx: ScenarioContext, label: string, read: TypedRead): SessionObservationEvidence & { kind: "available" } {
  if (!read.ok) {
    ctx.checks.add(`${label}.read`, false, { reason: read.reason })
    throw new Error(`${label}: typed read failed: ${read.reason}`)
  }
  ctx.checks.add(`${label}.read`, true)
  if (read.evidence.kind !== "available") {
    ctx.checks.add(`${label}.kind`, false, { kind: read.evidence.kind })
    throw new Error(`${label}: typed evidence is ${read.evidence.kind}`)
  }
  ctx.checks.add(`${label}.kind`, true)
  return read.evidence
}

function unavailable(
  ctx: ScenarioContext,
  label: string,
  read: TypedRead,
  reason: "session-missing" | "cross-location" | "unsupported",
): void {
  if (!read.ok) {
    ctx.checks.add(`${label}.read`, false, { reason: read.reason })
    throw new Error(`${label}: typed read failed: ${read.reason}`)
  }
  ctx.checks.add(`${label}.read`, true)
  if (read.evidence.kind !== "unavailable") {
    ctx.checks.add(`${label}.kind`, false, { kind: read.evidence.kind })
    throw new Error(`${label}: typed evidence is ${read.evidence.kind}`)
  }
  ctx.checks.add(`${label}.kind`, true)
  ctx.checks.equal(`${label}.reason`, read.evidence.reason, reason)
}

export async function runTypedScenarios(ctx: ScenarioContext): Promise<void> {
  const helloA = await waitHello(ctx, ctx.projectA)
  const helloB = await waitHello(ctx, ctx.projectB)
  const helloC = await waitHello(ctx, ctx.projectC)
  ctx.checks.equal("typed.hello.a", helloA.directory, ctx.projectA)
  ctx.checks.equal("typed.hello.b", helloB.directory, ctx.projectB)
  ctx.checks.equal("typed.hello.c", helloC.directory, ctx.projectC)

  const created = await ctx.api.createSession({
    directory: ctx.projectC,
    title: "watchdog-64 typed observation",
  })
  ctx.checks.equal("typed.created.location", created.directory, ctx.projectC)
  ctx.checks.equal("typed.created.session", created.id.length > 0, true)

  const firstRead = await readTyped(ctx, ctx.projectC, created.id)
  const first = available(ctx, "typed.first", firstRead)
  if (!firstRead.ok) return
  ctx.checks.equal("typed.first.contract", first.contractVersion, 1)
  ctx.checks.equal("typed.first.session", first.sessionID, created.id)
  ctx.checks.equal("typed.first.location", first.location.directory, ctx.projectC)
  ctx.checks.equal("typed.first.execution.state", first.execution.state, "idle")
  ctx.checks.equal("typed.first.execution.claimed", first.execution.claimed, false)
  ctx.checks.equal("typed.first.forms", first.forms, [])
  ctx.checks.equal("typed.first.retry", first.retry, null)
  ctx.checks.equal("typed.first.inbox.items", first.inbox.items, [])
  ctx.checks.equal("typed.first.inbox.cursor", first.cursor.inbox, first.inbox.cursor)
  ctx.checks.equal("typed.first.inbox.ordinal", first.inbox.ordinal, 1)
  ctx.checks.equal("typed.first.coverage", first.coverage, {
    execution: "exact",
    forms: "exact",
    retry: "exact",
    inbox: "exact",
  })
  ctx.checks.add("typed.first.observedAt", first.observedAt > 0, first.observedAt)

  const secondRead = await readTyped(ctx, ctx.projectC, created.id)
  const second = available(ctx, "typed.second", secondRead)
  if (!secondRead.ok) return
  ctx.checks.equal("typed.second.session", second.sessionID, created.id)
  ctx.checks.equal("typed.second.location", second.location.directory, ctx.projectC)
  ctx.checks.equal("typed.twoReads.opens", secondRead.diagnostics.opens, 2)
  ctx.checks.equal("typed.twoReads.closes", secondRead.diagnostics.closes, 2)
  ctx.checks.equal("typed.twoReads.pending", secondRead.diagnostics.pending, 0)
  ctx.checks.equal("typed.twoReads.active", secondRead.diagnostics.active, 0)
  ctx.checks.equal("typed.twoReads.quarantined", secondRead.diagnostics.quarantined, null)

  const missingID = `ses_watchdog64_typed_missing_${randomUUID().replaceAll("-", "")}`
  const missing = await readTyped(ctx, ctx.projectA, missingID)
  unavailable(ctx, "typed.missing", missing, "session-missing")
  if (missing.ok) {
    ctx.checks.equal("typed.missing.pending", missing.diagnostics.pending, 0)
    ctx.checks.equal("typed.missing.quarantined", missing.diagnostics.quarantined, null)
  }

  const crossSession = await ctx.api.createSession({
    directory: ctx.projectB,
    title: "watchdog-64 typed cross-location",
  })
  const cross = await readTyped(ctx, ctx.projectA, crossSession.id)
  unavailable(ctx, "typed.cross", cross, "cross-location")
  const owning = await readTyped(ctx, ctx.projectB, crossSession.id)
  const own = available(ctx, "typed.owning", owning)
  if (owning.ok) {
    ctx.checks.equal("typed.owning.location", own.location.directory, ctx.projectB)
    ctx.checks.equal("typed.owning.pending", owning.diagnostics.pending, 0)
    ctx.checks.equal("typed.owning.quarantined", owning.diagnostics.quarantined, null)
  }
}
