/**
 * Pure W9 verdict. It verifies the `.4` participating permission guard only.
 * It never claims a whole-host clear, production eligibility or W6/W7 repair.
 */

import type {
  GuardCapability,
  GuardedAdmit,
  GuardedBlockedResponse,
  GuardedHello,
  GuardedPromote,
  GuardedRead,
} from "./guarded-admission-contract.ts"

export type W9Verdict = "verified-participating-permission-guard" | "blocked" | "mismatch" | "failed"
export type FormWaitCoverage = "observed-uncovered" | "not-observed"

export interface GuardedDbFacts {
  /** All fields were read inside one read-only SQLite transaction. */
  readonly snapshot: "single-read-only-transaction"
  /** Message rows with the admitted inbox ID for the research session. */
  readonly messageIDCount: number
  /** Message rows whose data contains the fixed probe text. */
  readonly textCount: number
  readonly inboxRows: number
  readonly markerRows: number
  readonly guardRow: boolean
  readonly guardPermissionOpenCount: number | null
  readonly foreignGuardRow: boolean
  readonly permissionOpenRows: number
}

export interface W9ExperimentFacts {
  readonly seamAvailable: boolean
  readonly capability: GuardCapability | null
  readonly createdCapability: GuardCapability | null
  readonly expectedDirectory: string
  readonly researchSessionID: string | null
  readonly publicDirectory: string | null
  readonly initialRead: GuardedRead | null
  readonly foreign: {
    readonly sessionID: string | null
    readonly read: GuardedRead | null
    readonly admit: GuardedAdmit | null
    readonly guardRow: boolean | null
  }
  readonly pendingOne: {
    readonly listed: boolean
    readonly admit: GuardedAdmit | null
    readonly read: GuardedRead | null
    readonly rejected: boolean
    readonly afterReject: GuardedRead | null
  }
  readonly admission: {
    readonly result: GuardedAdmit | null
    readonly read: GuardedRead | null
    readonly publicInbox: number | null
  }
  readonly pendingTwo: {
    readonly listed: boolean
    readonly promote: GuardedPromote | null
    readonly read: GuardedRead | null
    readonly publicInbox: number | null
    readonly messageIDCount: number | null
    readonly markerRows: number | null
    readonly rejected: boolean
  }
  readonly delivery: {
    readonly result: GuardedPromote | null
    readonly read: GuardedRead | null
    readonly publicInbox: number | null
    readonly db: GuardedDbFacts | null
  }
  readonly form: {
    readonly sessionID: string | null
    readonly createdCapability: GuardCapability | null
    readonly pending: boolean
    readonly listed: boolean
    readonly admission: GuardedAdmit | null
    readonly publicInbox: number | null
    readonly stillPending: boolean
    readonly read: GuardedRead | null
  }
  readonly previous: {
    readonly started: boolean
    readonly failure: string | null
    readonly hello: GuardedHello | null
    readonly create: GuardedBlockedResponse | null
    readonly read: GuardedBlockedResponse | null
  }
  readonly cleanup: {
    readonly candidateStopped: boolean
    readonly candidatePortClosed: boolean
    readonly previousStopped: boolean
    readonly previousPortClosed: boolean
    readonly liveUntouched: boolean
    readonly artifactsUnchanged: boolean
  }
  readonly failure: string | null
}

export interface W9Result {
  readonly verdict: W9Verdict
  readonly green: boolean
  readonly blocked: boolean
  readonly productionEligible: false
  readonly claimsWholeHostClear: false
  readonly participatingScope: "permission-only"
  readonly formWaitCoverage: FormWaitCoverage
  readonly reason: string | null
}

const result = (
  verdict: W9Verdict,
  reason: string | null,
  formWaitCoverage: FormWaitCoverage,
): W9Result => ({
  verdict,
  green: verdict === "verified-participating-permission-guard",
  blocked: verdict === "blocked",
  productionEligible: false,
  claimsWholeHostClear: false,
  participatingScope: "permission-only",
  formWaitCoverage,
  reason,
})

const formObserved = (facts: W9ExperimentFacts): boolean => {
  const admission = facts.form.admission
  return (
    facts.form.sessionID !== null &&
    capabilityOk(facts.form.createdCapability) &&
    facts.form.pending &&
    facts.form.listed &&
    facts.form.stillPending &&
    admission !== null &&
    admission.status === "admitted" &&
    admission.sessionID === facts.form.sessionID &&
    capabilityOk(admission.capability) &&
    typeof admission.inboxID === "string" &&
    admission.inboxID.length > 0 &&
    facts.form.publicInbox === 1 &&
    facts.form.read !== null &&
    facts.form.read.sessionID === facts.form.sessionID &&
    readIs(facts.form.read, {
      status: "ok",
      guard: "valid",
      permission: "none",
      inbox: 0,
      markers: 0,
    })
  )
}

/**
 * Count only successfully decoded, capability-valid `admitted` responses. An
 * unknown/error/blocked attempt is not evidence of either admission or refusal.
 * This is not the total number of admission attempts.
 */
export function confirmedGuardedAdmissions(facts: W9ExperimentFacts): number {
  const research = facts.researchSessionID
  const form = facts.form.sessionID
  const main =
    research !== null &&
    facts.admission.result !== null &&
    facts.admission.result.status === "admitted" &&
    facts.admission.result.sessionID === research &&
    capabilityOk(facts.admission.result.capability)
      ? 1
      : 0
  const formAdmission =
    form !== null &&
    facts.form.admission !== null &&
    facts.form.admission.status === "admitted" &&
    facts.form.admission.sessionID === form &&
    capabilityOk(facts.form.admission.capability)
      ? 1
      : 0
  return main + formAdmission
}

const failed = (facts: W9ExperimentFacts, reason: string): W9Result =>
  result("mismatch", reason, formObserved(facts) ? "observed-uncovered" : "not-observed")

function capabilityOk(capability: GuardCapability | null): boolean {
  return (
    capability !== null &&
    capability.version === 1 &&
    capability.scope === "permission-only" &&
    capability.assumption === "participating-writers-assumption" &&
    capability.productionEligible === false &&
    capability.researchOnly === true
  )
}

function readIs(
  read: GuardedRead | null,
  expected: {
    readonly status?: "ok" | "unknown"
    readonly guard?: "valid" | "missing" | "invalid"
    readonly permission?: "none" | "pending" | "unsupported"
    readonly inbox?: number
    readonly markers?: number
    readonly permissionOpenCount?: number
  },
): read is GuardedRead {
  if (read === null || !capabilityOk(read.capability)) return false
  if (expected.status !== undefined && read.status !== expected.status) return false
  if (expected.guard !== undefined && read.guard !== expected.guard) return false
  if (expected.permission !== undefined && read.permission !== expected.permission) return false
  if (expected.inbox !== undefined && read.inboxPending !== expected.inbox) return false
  if (expected.markers !== undefined && read.markers !== expected.markers) return false
  if (
    expected.permissionOpenCount !== undefined &&
    read.permissionOpenCount !== expected.permissionOpenCount
  ) {
    return false
  }
  return true
}

function blockedResponse(
  response: GuardedBlockedResponse | null,
  blocked: "unsupported" | "not-research-session",
): boolean {
  return response !== null && response.ok === false && response.blocked === blocked
}

function bindingIssue(facts: W9ExperimentFacts): string | null {
  const research = facts.researchSessionID
  const foreign = facts.foreign.sessionID
  const form = facts.form.sessionID
  if (research === null || foreign === null || form === null) {
    return "one of the research, foreign or form sessions is missing"
  }
  if (new Set([research, foreign, form]).size !== 3) {
    return "the research, foreign and form session identities are not distinct"
  }
  if (facts.publicDirectory !== facts.expectedDirectory) {
    return "the research session is not at the requested location"
  }

  const entries: ReadonlyArray<{
    readonly name: string
    readonly response: { readonly sessionID: string; readonly capability: GuardCapability | null } | null
    readonly expectedSessionID: string
  }> = [
    { name: "initialRead", response: facts.initialRead, expectedSessionID: research },
    { name: "foreign.read", response: facts.foreign.read, expectedSessionID: foreign },
    { name: "foreign.admit", response: facts.foreign.admit, expectedSessionID: foreign },
    { name: "pendingOne.read", response: facts.pendingOne.read, expectedSessionID: research },
    { name: "pendingOne.admit", response: facts.pendingOne.admit, expectedSessionID: research },
    { name: "pendingOne.afterReject", response: facts.pendingOne.afterReject, expectedSessionID: research },
    { name: "admission.read", response: facts.admission.read, expectedSessionID: research },
    { name: "admission.result", response: facts.admission.result, expectedSessionID: research },
    { name: "pendingTwo.read", response: facts.pendingTwo.read, expectedSessionID: research },
    { name: "pendingTwo.promote", response: facts.pendingTwo.promote, expectedSessionID: research },
    { name: "delivery.read", response: facts.delivery.read, expectedSessionID: research },
    { name: "delivery.result", response: facts.delivery.result, expectedSessionID: research },
    { name: "form.read", response: facts.form.read, expectedSessionID: form },
    { name: "form.admission", response: facts.form.admission, expectedSessionID: form },
  ]
  for (const entry of entries) {
    if (entry.response === null) continue
    if (!capabilityOk(entry.response.capability)) {
      return `${entry.name} carries a wrong or missing capability`
    }
    if (entry.response.sessionID !== entry.expectedSessionID) {
      return `${entry.name} is bound to the wrong session`
    }
  }
  if (!capabilityOk(facts.capability)) return "hello has a wrong or missing capability"
  if (!capabilityOk(facts.createdCapability)) return "create has a wrong or missing capability"
  if (!capabilityOk(facts.form.createdCapability)) return "the form create has a wrong or missing capability"
  return null
}

export function classifyGuardedAdmission(facts: W9ExperimentFacts): W9Result {
  if (facts.failure !== null) return result("failed", facts.failure, formObserved(facts) ? "observed-uncovered" : "not-observed")
  if (!facts.seamAvailable) return result("blocked", "the permissionWaitGuard seam is unavailable", "not-observed")
  if (!capabilityOk(facts.capability)) return failed(facts, "the guard capability is not the exact research-only permission scope")
  const identityIssue = bindingIssue(facts)
  if (identityIssue !== null) return failed(facts, identityIssue)

  if (facts.researchSessionID === null) return failed(facts, "the research session was not created")
  if (facts.publicDirectory !== facts.expectedDirectory) {
    return failed(facts, "the created session is not at the requested location")
  }
  if (
    !readIs(facts.initialRead, {
      status: "ok",
      guard: "valid",
      permission: "none",
      inbox: 0,
      markers: 0,
      permissionOpenCount: 0,
    }) ||
    facts.initialRead.guardVersion !== 1 ||
    facts.initialRead.generation === undefined
  ) {
    return failed(facts, "the initial guard read is not valid/none with zero inbox and markers")
  }

  if (facts.foreign.sessionID === null) return failed(facts, "no public foreign session was created")
  if (!readIs(facts.foreign.read, { status: "unknown", guard: "missing", permission: "unsupported", inbox: 0, markers: 0 })) {
    return failed(facts, "the foreign session read was not rejected as non-research")
  }
  if (facts.foreign.read.reason !== "not-research-session") {
    return failed(facts, "the foreign session read lacks the not-research-session reason")
  }
  if (
    facts.foreign.admit === null ||
    facts.foreign.admit.status !== "unknown" ||
    facts.foreign.admit.reason !== "not-research-session"
  ) {
    return failed(facts, "the foreign session admission was not rejected as non-research")
  }
  if (facts.foreign.guardRow !== false) {
    return failed(facts, "the foreign session has a guard row")
  }

  if (!facts.pendingOne.listed) return failed(facts, "pending permission #1 was not listed")
  if (
    facts.pendingOne.admit === null ||
    facts.pendingOne.admit.status !== "blocked" ||
    facts.pendingOne.admit.reason !== "permission-pending"
  ) {
    return failed(facts, "guarded admission was not blocked by pending permission #1")
  }
  if (!readIs(facts.pendingOne.read, { status: "ok", guard: "valid", permission: "pending", inbox: 0, markers: 0 })) {
    return failed(facts, "pending permission #1 did not leave zero inbox/markers")
  }
  if (!facts.pendingOne.rejected) return failed(facts, "pending permission #1 was not rejected")
  if (!readIs(facts.pendingOne.afterReject, { status: "ok", guard: "valid", permission: "none", inbox: 0, markers: 0 })) {
    return failed(facts, "the guard did not return to permission none after rejecting #1")
  }

  if (facts.admission.result === null || facts.admission.result.status !== "admitted") {
    return failed(facts, "guarded admission was not admitted after clearing permission #1")
  }
  const inboxID = facts.admission.result.inboxID
  if (typeof inboxID !== "string" || inboxID.length === 0) {
    return failed(facts, "the admitted response has no unique inboxID")
  }
  if (!readIs(facts.admission.read, { status: "ok", guard: "valid", permission: "none", inbox: 1, markers: 1 })) {
    return failed(facts, "the admitted read is not one inbox row and one marker")
  }
  if (facts.admission.publicInbox !== 1) {
    return failed(facts, "the public inbox did not show exactly one queued message after admission")
  }

  if (!facts.pendingTwo.listed) return failed(facts, "pending permission #2 was not listed")
  if (
    facts.pendingTwo.promote === null ||
    facts.pendingTwo.promote.status !== "blocked" ||
    facts.pendingTwo.promote.reason !== "delivery-blocked"
  ) {
    return failed(facts, "promote was not blocked by pending permission #2")
  }
  if (
    !readIs(facts.pendingTwo.read, {
      status: "ok",
      guard: "valid",
      permission: "pending",
      inbox: 1,
      markers: 1,
    })
  ) {
    return failed(facts, "pending permission #2 did not preserve the inbox and marker")
  }
  if (facts.pendingTwo.publicInbox !== 1) {
    return failed(facts, "the public inbox did not retain the queued message while #2 was pending")
  }
  if (facts.pendingTwo.messageIDCount !== 0) {
    return failed(facts, "the queued message already exists in session_message while #2 is pending")
  }
  if (facts.pendingTwo.markerRows !== 1) {
    return failed(facts, "the admitted marker was not retained while #2 is pending")
  }
  if (!facts.pendingTwo.rejected) return failed(facts, "pending permission #2 was not rejected")

  if (
    facts.delivery.result === null ||
    facts.delivery.result.status !== "delivered" ||
    facts.delivery.result.promoted !== 1
  ) {
    return failed(facts, "promote did not report delivered with promoted=1")
  }
  if (!readIs(facts.delivery.read, { status: "ok", guard: "valid", permission: "none", inbox: 0, markers: 0 })) {
    return failed(facts, "the final read is not permission none with zero inbox/markers")
  }
  if (facts.delivery.publicInbox !== 0) {
    return failed(facts, "the public inbox still has the delivered message")
  }
  const db = facts.delivery.db
  if (db === null) return failed(facts, "the final database facts are unavailable")
  if (db.snapshot !== "single-read-only-transaction") {
    return failed(facts, "the final database facts were not read from one snapshot")
  }
  if (db.messageIDCount !== 1 || db.textCount !== 1) {
    return failed(facts, "the delivered message was not stored exactly once")
  }
  if (db.inboxRows !== 0 || db.markerRows !== 0) {
    return failed(facts, "the final database still has inbox or marker rows")
  }
  if (!db.guardRow || db.guardPermissionOpenCount !== 0) {
    return failed(facts, "the research guard row is missing or still has an open permission count")
  }
  if (db.foreignGuardRow) return failed(facts, "the foreign session still has a guard row")
  if (db.permissionOpenRows !== 0) return failed(facts, "the permission journal still has an open row")

  if (facts.form.admission === null) {
    return failed(facts, "the form research session did not receive a guarded admission attempt")
  }
  if (facts.form.admission.status !== "admitted") {
    return failed(facts, `the form guarded admission was ${facts.form.admission.status}, not admitted`)
  }
  if (!facts.form.stillPending || facts.form.publicInbox !== 1) {
    return failed(facts, "the form did not remain pending with one queued research admission")
  }
  if (!formObserved(facts)) {
    return failed(facts, "the permission-only seam did not demonstrate the form-wait coverage limitation")
  }

  if (facts.previous.failure !== null) {
    return result("blocked", "the previous .3 negative failed before an interface verdict", "observed-uncovered")
  }
  if (!facts.previous.started) return result("blocked", "the previous .3 negative instance was not started", "observed-uncovered")
  if (facts.previous.hello === null || facts.previous.hello.seamAvailable !== false) {
    return result("mismatch", "the previous .3 candidate unexpectedly exposes the guard seam", "observed-uncovered")
  }
  if (facts.previous.hello.capability !== null) {
    return result("mismatch", "the previous .3 candidate reports a guard capability", "observed-uncovered")
  }
  if (!blockedResponse(facts.previous.create, "unsupported") || !blockedResponse(facts.previous.read, "unsupported")) {
    return result("mismatch", "the previous .3 candidate did not return unsupported for guard operations", "observed-uncovered")
  }

  if (
    !facts.cleanup.candidateStopped ||
    !facts.cleanup.candidatePortClosed ||
    !facts.cleanup.previousStopped ||
    !facts.cleanup.previousPortClosed ||
    !facts.cleanup.liveUntouched ||
    !facts.cleanup.artifactsUnchanged
  ) {
    return result("failed", "isolation cleanup or artifact verification failed", "observed-uncovered")
  }

  return result("verified-participating-permission-guard", null, "observed-uncovered")
}
