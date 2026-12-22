/**
 * Pure W10 verdict scaffold for the future `.5` permission+form guard.
 * No host is started here. It is fail-closed on an unpinned artifact and
 * never claims a whole-host clear or production eligibility.
 */

import type { FormGuardDbFacts } from "./form-guard-db.ts"
import type {
  FormGuardAdmit,
  FormGuardCapability,
  FormGuardPromote,
  FormGuardRead,
} from "./form-guard-contract.ts"

export type W10Verdict = "verified-participating-permission-form-guard" | "blocked" | "mismatch" | "failed"
export type GlobalFormCoverage = "observed" | "not-observed"

export interface PublicInboxItemFact {
  readonly id: string
  readonly type: "user"
  readonly delivery: "queue"
}

export interface W10ExperimentFacts {
  readonly artifactPinned: boolean
  readonly artifactIssue: string | null
  readonly seamAvailable: boolean
  readonly capability: FormGuardCapability | null
  readonly createdCapability: FormGuardCapability | null
  readonly formCreatedCapability: FormGuardCapability | null
  readonly expectedDirectory: string
  readonly publicDirectory: string | null
  readonly foreignDirectory: string | null
  readonly formDirectory: string | null
  readonly researchSessionID: string | null
  readonly foreignSessionID: string | null
  readonly formSessionID: string | null
  readonly initialRead: FormGuardRead | null
  readonly foreign: {
    readonly read: FormGuardRead | null
    readonly admit: FormGuardAdmit | null
    readonly guardRow: boolean | null
  }
  readonly permissionPending: {
    readonly listed: boolean
    readonly listedAfter: boolean
    readonly read: FormGuardRead | null
    readonly readAfterAdmit: FormGuardRead | null
    readonly admit: FormGuardAdmit | null
  }
  readonly formPending: {
    readonly listed: boolean
    readonly listedAfter: boolean
    readonly read: FormGuardRead | null
    readonly readAfterAdmit: FormGuardRead | null
    readonly admit: FormGuardAdmit | null
    readonly inboxPending: number | null
    readonly markers: number | null
  }
  readonly formCancelledAdmission: {
    readonly result: FormGuardAdmit | null
    readonly read: FormGuardRead | null
    readonly publicInbox: number | null
    readonly publicInboxItem: PublicInboxItemFact | null
  }
  readonly newFormPending: {
    readonly read: FormGuardRead | null
    readonly promote: FormGuardPromote | null
    readonly publicInbox: number | null
    readonly publicInboxItem: PublicInboxItemFact | null
    readonly db: FormGuardDbFacts | null
  }
  readonly formCancelledDelivery: {
    readonly result: FormGuardPromote | null
    readonly read: FormGuardRead | null
    readonly publicInbox: number | null
    readonly publicInboxItem: PublicInboxItemFact | null
    readonly db: FormGuardDbFacts | null
  }
  readonly global: {
    readonly attempted: boolean
    readonly observed: boolean
    readonly listedBefore: boolean
    readonly cancelled: boolean | null
    readonly stillPending: boolean
    readonly publicInboxBefore: number | null
    readonly publicInboxAfter: number | null
    readonly read: FormGuardRead | null
    readonly admit: FormGuardAdmit | null
  }
  readonly cleanup: {
    readonly candidateStopped: boolean
    readonly candidatePortClosed: boolean
    readonly previousStarted: boolean
    readonly previousStopped: boolean
    readonly previousPortClosed: boolean
    readonly liveUntouched: boolean
    readonly artifactsUnchanged: boolean
  }
  readonly failure: string | null
}

export interface W10Result {
  readonly verdict: W10Verdict
  readonly green: boolean
  readonly blocked: boolean
  readonly productionEligible: false
  readonly claimsWholeHostClear: false
  readonly participatingScope: "participating-permission+form"
  readonly globalFormCoverage: GlobalFormCoverage
  readonly reason: string | null
}

const result = (
  verdict: W10Verdict,
  reason: string | null,
  globalFormCoverage: GlobalFormCoverage,
): W10Result => ({
  verdict,
  green: verdict === "verified-participating-permission-form-guard",
  blocked: verdict === "blocked",
  productionEligible: false,
  claimsWholeHostClear: false,
  participatingScope: "participating-permission+form",
  globalFormCoverage,
  reason,
})

const globalObserved = (facts: W10ExperimentFacts): boolean =>
  facts.global.attempted &&
  facts.global.observed &&
  facts.global.listedBefore &&
  facts.global.cancelled === true &&
  facts.global.stillPending &&
  facts.global.publicInboxBefore !== null &&
  facts.global.publicInboxAfter !== null &&
  facts.global.publicInboxBefore === facts.global.publicInboxAfter &&
  facts.global.read !== null &&
  facts.global.read.sessionID === facts.researchSessionID &&
  capabilityOk(facts.global.read.capability) &&
  readIs(facts.global.read, { status: "unknown", global: "pending", guardVersion: 2 }) &&
  facts.global.admit !== null &&
  facts.global.admit.sessionID === facts.researchSessionID &&
  capabilityOk(facts.global.admit.capability) &&
  facts.global.admit.status === "blocked" &&
  facts.global.admit.reason === "guard-unknown"

function capabilityOk(capability: FormGuardCapability | null): boolean {
  return (
    capability !== null &&
    capability.version === 2 &&
    capability.scope === "participating-permission+form" &&
    capability.assumption === "participating-writers-assumption" &&
    capability.productionEligible === false &&
    capability.researchOnly === true
  )
}

interface ReadExpectation {
  readonly status?: "ok" | "unknown"
  readonly guard?: "valid" | "missing" | "invalid"
  readonly permission?: "none" | "pending" | "unsupported"
  readonly form?: "none" | "pending" | "unsupported"
  readonly global?: "none" | "pending" | "unsupported"
  readonly inbox?: number
  readonly markers?: number
  readonly permissionOpenCount?: number
  readonly guardVersion?: number
}

function readIs(read: FormGuardRead | null, expected: ReadExpectation): read is FormGuardRead {
  if (read === null || !capabilityOk(read.capability)) return false
  if (expected.status !== undefined && read.status !== expected.status) return false
  if (expected.guard !== undefined && read.guard !== expected.guard) return false
  if (expected.permission !== undefined && read.permission !== expected.permission) return false
  if (expected.form !== undefined && read.form !== expected.form) return false
  if (expected.global !== undefined && read.global !== expected.global) return false
  if (expected.inbox !== undefined && read.inboxPending !== expected.inbox) return false
  if (expected.markers !== undefined && read.markers !== expected.markers) return false
  if (expected.permissionOpenCount !== undefined && read.permissionOpenCount !== expected.permissionOpenCount) {
    return false
  }
  if (expected.guardVersion !== undefined && read.guardVersion !== expected.guardVersion) return false
  return true
}

function dbPendingOk(db: FormGuardDbFacts | null): boolean {
  return (
    db !== null &&
    db.snapshot === "single-read-only-transaction" &&
    db.messageIDCount === 0 &&
    db.textCount === 0 &&
    db.inboxRows === 1 &&
    db.markerRows === 1 &&
    db.requirementRows === 1 &&
    db.formGuardRow &&
    db.formGuardVersion === 2 &&
    db.formGuardCoverage === "participating-permission+form" &&
    db.formGuardPermissionOpenCount === 0 &&
    db.researchGuardRow &&
    db.researchGuardVersion === 2 &&
    db.researchGuardCoverage === "participating-permission+form" &&
    db.researchGuardPermissionOpenCount === 0 &&
    !db.foreignGuardRow &&
    db.permissionOpenRows === 0 &&
    db.formOpenRows > 0 &&
    db.globalFormOpenRows === 0
  )
}

function dbFinalOk(db: FormGuardDbFacts | null): boolean {
  return (
    db !== null &&
    db.snapshot === "single-read-only-transaction" &&
    db.messageIDCount === 1 &&
    db.textCount === 1 &&
    db.inboxRows === 0 &&
    db.markerRows === 0 &&
    db.requirementRows === 0 &&
    db.formGuardRow &&
    db.formGuardVersion === 2 &&
    db.formGuardCoverage === "participating-permission+form" &&
    db.formGuardPermissionOpenCount === 0 &&
    db.researchGuardRow &&
    db.researchGuardVersion === 2 &&
    db.researchGuardCoverage === "participating-permission+form" &&
    db.researchGuardPermissionOpenCount === 0 &&
    !db.foreignGuardRow &&
    db.permissionOpenRows === 0 &&
    db.formOpenRows === 0 &&
    db.globalFormOpenRows === 0
  )
}

function identitiesOk(facts: W10ExperimentFacts): string | null {
  const research = facts.researchSessionID
  const foreign = facts.foreignSessionID
  const form = facts.formSessionID
  if (research === null || foreign === null || form === null) return "a named session is missing"
  if (new Set([research, foreign, form]).size !== 3) return "research, foreign and form sessions are not distinct"
  if (facts.publicDirectory !== facts.expectedDirectory) return "the research session is not at the requested location"
  if (facts.foreignDirectory !== facts.expectedDirectory) return "the foreign session is not at the requested location"
  if (facts.formDirectory !== facts.expectedDirectory) return "the form session is not at the requested location"

  const entries: ReadonlyArray<{
    readonly name: string
    readonly response: { readonly sessionID: string; readonly capability: FormGuardCapability | null } | null
    readonly expected: string
  }> = [
    { name: "initialRead", response: facts.initialRead, expected: research },
    { name: "foreign.read", response: facts.foreign.read, expected: foreign },
    { name: "foreign.admit", response: facts.foreign.admit, expected: foreign },
    { name: "permissionPending.read", response: facts.permissionPending.read, expected: research },
    { name: "permissionPending.readAfterAdmit", response: facts.permissionPending.readAfterAdmit, expected: research },
    { name: "permissionPending.admit", response: facts.permissionPending.admit, expected: research },
    { name: "formPending.read", response: facts.formPending.read, expected: form },
    { name: "formPending.readAfterAdmit", response: facts.formPending.readAfterAdmit, expected: form },
    { name: "formPending.admit", response: facts.formPending.admit, expected: form },
    { name: "formCancelledAdmission.read", response: facts.formCancelledAdmission.read, expected: form },
    { name: "formCancelledAdmission.result", response: facts.formCancelledAdmission.result, expected: form },
    { name: "newFormPending.read", response: facts.newFormPending.read, expected: form },
    { name: "newFormPending.promote", response: facts.newFormPending.promote, expected: form },
    { name: "formCancelledDelivery.read", response: facts.formCancelledDelivery.read, expected: form },
    { name: "formCancelledDelivery.result", response: facts.formCancelledDelivery.result, expected: form },
    { name: "global.read", response: facts.global.read, expected: research },
    { name: "global.admit", response: facts.global.admit, expected: research },
  ]
  for (const entry of entries) {
    if (entry.response === null) continue
    if (!capabilityOk(entry.response.capability)) return `${entry.name} has a wrong capability`
    if (entry.response.sessionID !== entry.expected) return `${entry.name} is bound to the wrong session`
  }
  if (!capabilityOk(facts.capability)) return "hello capability is wrong"
  if (!capabilityOk(facts.createdCapability)) return "create capability is wrong"
  if (!capabilityOk(facts.formCreatedCapability)) return "form create capability is wrong"
  return null
}

/** Count only confirmed, bound, capability-valid admitted responses; not attempts. */
export function confirmedFormGuardAdmissions(facts: W10ExperimentFacts): number {
  const check = (response: FormGuardAdmit | null, sessionID: string | null): number =>
    response !== null &&
    sessionID !== null &&
    response.status === "admitted" &&
    response.sessionID === sessionID &&
    capabilityOk(response.capability) &&
    typeof response.inboxID === "string" &&
    response.inboxID.length > 0
      ? 1
      : 0
  return (
    check(facts.foreign.admit, facts.foreignSessionID) +
    check(facts.permissionPending.admit, facts.researchSessionID) +
    check(facts.formPending.admit, facts.formSessionID) +
    check(facts.formCancelledAdmission.result, facts.formSessionID) +
    check(facts.global.admit, facts.researchSessionID)
  )
}

export function classifyFormGuard(facts: W10ExperimentFacts): W10Result {
  if (!facts.artifactPinned) {
    return result("blocked", facts.artifactIssue ?? "candidate-artifact-not-pinned", "not-observed")
  }
  if (facts.artifactIssue !== null) {
    return result("mismatch", facts.artifactIssue, "not-observed")
  }
  if (facts.failure !== null) return result("failed", facts.failure, globalObserved(facts) ? "observed" : "not-observed")
  if (!facts.seamAvailable) return result("blocked", "the permissionWaitGuard seam is unavailable", "not-observed")
  if (!capabilityOk(facts.capability)) return result("mismatch", "the guard capability is not version 2 permission+form", "not-observed")
  const identity = identitiesOk(facts)
  if (identity !== null) return result("mismatch", identity, "not-observed")

  if (
    !readIs(facts.initialRead, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "none",
      global: "none",
      inbox: 0,
      markers: 0,
      permissionOpenCount: 0,
      guardVersion: 2,
    })
  ) {
    return result("mismatch", "the initial read is not valid/empty", "not-observed")
  }
  if (
    !readIs(facts.foreign.read, {
      status: "unknown",
      guard: "missing",
      permission: "unsupported",
      form: "unsupported",
      global: "unsupported",
    }) ||
    facts.foreign.read.reason !== "not-research-session" ||
    facts.foreign.admit?.status !== "unknown" ||
    facts.foreign.admit.reason !== "not-research-session" ||
    facts.foreign.guardRow !== false
  ) {
    return result("mismatch", "the foreign session was not rejected as non-research", "not-observed")
  }

  if (
    !facts.permissionPending.listed ||
    !facts.permissionPending.listedAfter ||
    !readIs(facts.permissionPending.readAfterAdmit, {
      status: "ok",
      guard: "valid",
      permission: "pending",
      form: "none",
      global: "none",
      inbox: 0,
      markers: 0,
      permissionOpenCount: 1,
      guardVersion: 2,
    }) ||
    !readIs(facts.permissionPending.read, {
      status: "ok",
      guard: "valid",
      permission: "pending",
      form: "none",
      global: "none",
      inbox: 0,
      markers: 0,
      guardVersion: 2,
    }) ||
    facts.permissionPending.admit?.status !== "blocked" ||
    facts.permissionPending.admit.reason !== "wait-pending"
  ) {
    return result("mismatch", "pending permission did not block admission", "not-observed")
  }

  if (
    !facts.formPending.listed ||
    !facts.formPending.listedAfter ||
    !readIs(facts.formPending.readAfterAdmit, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "pending",
      global: "none",
      inbox: 0,
      markers: 0,
      guardVersion: 2,
    }) ||
    !readIs(facts.formPending.read, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "pending",
      global: "none",
      inbox: 0,
      markers: 0,
      guardVersion: 2,
    }) ||
    facts.formPending.admit?.status !== "blocked" ||
    facts.formPending.admit.reason !== "wait-pending" ||
    facts.formPending.inboxPending !== 0 ||
    facts.formPending.markers !== 0
  ) {
    return result("mismatch", "pending form did not block admission", "not-observed")
  }

  if (
    facts.formCancelledAdmission.result?.status !== "admitted" ||
    typeof facts.formCancelledAdmission.result.inboxID !== "string" ||
    !readIs(facts.formCancelledAdmission.read, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "none",
      global: "none",
      inbox: 1,
      markers: 1,
      guardVersion: 2,
    }) ||
    facts.formCancelledAdmission.publicInbox !== 1 ||
    facts.formCancelledAdmission.publicInboxItem?.id !== facts.formCancelledAdmission.result.inboxID ||
    facts.formCancelledAdmission.publicInboxItem.type !== "user" ||
    facts.formCancelledAdmission.publicInboxItem.delivery !== "queue"
  ) {
    return result("mismatch", "admission after form cancel did not queue exactly one row", "not-observed")
  }

  if (
    !readIs(facts.newFormPending.read, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "pending",
      global: "none",
      inbox: 1,
      markers: 1,
      guardVersion: 2,
    }) ||
    facts.newFormPending.promote?.status !== "blocked" ||
    facts.newFormPending.promote.reason !== "delivery-blocked" ||
    facts.newFormPending.publicInbox !== 1 ||
    facts.newFormPending.publicInboxItem?.id !== facts.formCancelledAdmission.result.inboxID ||
    facts.newFormPending.publicInboxItem.type !== "user" ||
    facts.newFormPending.publicInboxItem.delivery !== "queue" ||
    !dbPendingOk(facts.newFormPending.db)
  ) {
    return result("mismatch", "new pending form did not block promote or lost its queue/provenance", "not-observed")
  }

  if (
    facts.formCancelledDelivery.result?.status !== "delivered" ||
    facts.formCancelledDelivery.result.promoted !== 1 ||
    !readIs(facts.formCancelledDelivery.read, {
      status: "ok",
      guard: "valid",
      permission: "none",
      form: "none",
      global: "none",
      inbox: 0,
      markers: 0,
      guardVersion: 2,
    }) ||
    facts.formCancelledDelivery.publicInbox !== 0 ||
    facts.formCancelledDelivery.publicInboxItem !== null ||
    !dbFinalOk(facts.formCancelledDelivery.db)
  ) {
    return result("mismatch", "form cancel did not deliver exactly one message", "not-observed")
  }

  if (!facts.global.observed || !facts.global.listedBefore) {
    return result("blocked", "global form wait was not observed; this is not a green clear", "not-observed")
  }
  if (!globalObserved(facts)) {
    return result(
      "mismatch",
      "the observed global form wait did not match the required read/admission/inbox facts",
      "not-observed",
    )
  }

  if (
    !facts.cleanup.candidateStopped ||
    !facts.cleanup.candidatePortClosed ||
    (facts.cleanup.previousStarted
      ? !facts.cleanup.previousStopped || !facts.cleanup.previousPortClosed
      : facts.cleanup.previousStopped || facts.cleanup.previousPortClosed) ||
    !facts.cleanup.liveUntouched ||
    !facts.cleanup.artifactsUnchanged
  ) {
    return result("failed", "isolation cleanup or artifact verification failed", "observed")
  }

  return result("verified-participating-permission-form-guard", null, "observed")
}
