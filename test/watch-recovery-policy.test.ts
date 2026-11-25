/**
 * Pure responsibility-recovery gates. No host, ledger or model input is a
 * substitute for the persisted old quiescence proof and the explicit new owner.
 */

import { describe, expect, test } from "bun:test"

import type { WatchTaskRecord } from "../src/domain/watch.ts"
import {
  delegatedRecoveryTermsDigest,
  parentCascadeTermsDigest,
} from "../src/watch/delegation-recovery.ts"
import {
  readRecoveryAuditHostFence,
  readRecoveryHostFence,
  readRecoveryIntent,
  readRecoveryMode,
  recoveryGate,
  recoveryTermsDigest,
  WATCH_RECOVERY_TERMS,
  type RecoveryGateInput,
  type RecoveryHostFacts,
} from "../src/watch/recovery.ts"

function task(overrides: Partial<WatchTaskRecord> = {}): WatchTaskRecord {
  return {
    taskID: "task-a",
    initiatorSessionID: "ses_a",
    targetSessionID: "ses_a",
    goal: "ship the task",
    mode: "alert",
    watchState: "active",
    taskState: "in-progress",
    version: 3,
    generation: 1,
    attemptsUsed: 0,
    ownerActivation: "act-old",
    reportedWaits: [],
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  }
}

function host(overrides: Partial<RecoveryHostFacts> = {}): RecoveryHostFacts {
  return {
    contractVersion: 1,
    location: "/tmp/project",
    peerScope: "default",
    bootID: "boot-1",
    incarnation: "inc-1",
    revision: 5,
    inboxFrontier: 7,
    inboxOrdinal: 8,
    inboxCoverage: "exact",
    trusted: true,
    gap: false,
    reason: null,
    ...overrides,
  }
}

function input(overrides: Partial<RecoveryGateInput> = {}): RecoveryGateInput {
  return {
    task: task(),
    oldOwnerActivation: "act-old",
    oldGeneration: 1,
    expectedTaskVersion: 3,
    newOwnerActivation: "act-new",
    targetSessionID: "ses_a",
    mode: "alert",
    intent: "transfer-only",
    stop: { state: "quiesced", ownerActivation: "act-old", generation: 1, closedAt: 2_000 },
    taskAttemptOpen: false,
    sessionUnresolved: false,
    host: host(),
    directory: "/tmp/project",
    peerScope: "default",
    closing: false,
    now: 2_100,
    ...overrides,
  }
}

describe("recovery gate", () => {
  test("blocks alert transfer-only even with a trusted stable host snapshot", () => {
    const result = recoveryGate(input())
    expect(result.allowed).toBe(false)
    expect(result.stopReason).toBe("wait-ownership-unverified")
    expect(result.resultingWatchState).toBeNull()
    expect(result.missingEvidence).toBe(
      "requires a trusted wait-ownership proof that excludes a new pending wait",
    )
    expect(result.gates).toContainEqual({
      gate: "wait-ownership",
      ok: false,
      reason: "requires a trusted wait-ownership proof that excludes a new pending wait",
      observed: "unavailable",
      required: "a trusted wait-ownership proof that excludes a new pending wait",
    })
    // The old collector's stable host read, a missing observation, or an empty
    // or open reported-wait list is not a substitute for wait-ownership proof.
    const wait = {
      waitID: "wait-1",
      waitKind: "human" as const,
      waitFor: "a reply",
      reason: "waiting for the user",
      reference: "ref-1",
      at: 1_000,
    }
    for (const variant of [
      input({ task: task({ reportedWaits: [] }), host: host({ trusted: true }) }),
      input({
        task: task({ reportedWaits: [] }),
        host: host({
          contractVersion: null,
          bootID: null,
          incarnation: null,
          revision: null,
          inboxFrontier: null,
          inboxOrdinal: null,
          inboxCoverage: null,
          trusted: false,
        }),
      }),
      input({ task: task({ watchState: "paused", reportedWaits: [wait] }), host: host({ trusted: true }) }),
      input({ task: task({ watchState: "paused", reportedWaits: [{ ...wait, waitUntil: 1_500 }] }) }),
    ]) {
      expect(recoveryGate(variant)).toMatchObject({
        allowed: false,
        stopReason: "wait-ownership-unverified",
      })
    }
  })

  test("limited-correction transfer-only preserves a paused or active watch", () => {
    const limited = { mode: "limited-correction" as const, deployment: "single-host-same-location" as const }
    expect(recoveryGate(input({ ...limited, task: task({ watchState: "paused" }) }))).toMatchObject({
      allowed: true,
      resultingWatchState: "paused",
    })
    expect(recoveryGate(input({ ...limited, task: task({ watchState: "active" }) }))).toMatchObject({
      allowed: true,
      resultingWatchState: "active",
    })
  })

  test("resume-monitoring needs the verified host baseline and returns active", () => {
    expect(
      recoveryGate(
        input({
          task: task({ watchState: "paused" }),
          intent: "resume-monitoring",
          host: null,
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "resume-host-unready" })
    expect(
      recoveryGate(
        input({
          task: task({ watchState: "paused" }),
          intent: "resume-monitoring",
          host: host({ inboxFrontier: null }),
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "resume-host-unready" })
    expect(
      recoveryGate(input({ task: task({ watchState: "paused" }), intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: true, resultingWatchState: "active" })
    // An active task is not evidence of a fresh baseline for the new owner.
    expect(
      recoveryGate(input({ task: task({ watchState: "active" }), intent: "resume-monitoring", host: null })),
    ).toMatchObject({ allowed: false, stopReason: "resume-host-unready" })
  })

  test("the host contract is validated strictly, not by non-null fields", () => {
    const limited = { mode: "limited-correction" as const, deployment: "single-host-same-location" as const }
    expect(
      recoveryGate(input({ ...limited, host: host({ bootID: "" }) })),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
    expect(
      recoveryGate(input({ ...limited, host: host({ incarnation: " " }) })),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
    expect(
      recoveryGate(input({ ...limited, host: host({ revision: -1 }) })),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
    expect(
      recoveryGate(input({ ...limited, host: host({ inboxFrontier: Number.NaN }) })),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
    expect(
      recoveryGate(input({ ...limited, host: host({ inboxCoverage: "live" }) })),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
  })

  test("allows a paused task but never resurrects an ended or completed one", () => {
    expect(
      recoveryGate(
        input({ task: task({ watchState: "paused" }), intent: "resume-monitoring" }),
      ).allowed,
    ).toBe(true)
    expect(recoveryGate(input({ task: task({ watchState: "ended" }) }))).toMatchObject({
      allowed: false,
      stopReason: "task-ended",
    })
    expect(recoveryGate(input({ task: task({ taskState: "completed" }) }))).toMatchObject({
      allowed: false,
      stopReason: "task-completed",
    })
  })

  test("requires the exact old owner, old generation and task version", () => {
    expect(recoveryGate(input({ oldOwnerActivation: "act-other" }))).toMatchObject({
      allowed: false,
      stopReason: "old-owner-mismatch",
    })
    expect(recoveryGate(input({ oldGeneration: 2 }))).toMatchObject({
      allowed: false,
      stopReason: "old-generation-mismatch",
    })
    expect(recoveryGate(input({ expectedTaskVersion: 4 }))).toMatchObject({
      allowed: false,
      stopReason: "task-version-stale",
    })
  })

  test("missing, pending, misbound or unclosed stop proof is refused", () => {
    expect(recoveryGate(input({ stop: { state: "missing", ownerActivation: null, generation: null, closedAt: null } }))).toMatchObject({
      allowed: false,
      stopReason: "stop-proof-missing",
    })
    expect(recoveryGate(input({ stop: { state: "stopping", ownerActivation: "act-old", generation: 1, closedAt: null } }))).toMatchObject({
      allowed: false,
      stopReason: "stop-proof-pending",
    })
    expect(recoveryGate(input({ stop: { state: "quiesced", ownerActivation: "act-other", generation: 1, closedAt: 2_000 } }))).toMatchObject({
      allowed: false,
      stopReason: "stop-proof-binding",
    })
    expect(recoveryGate(input({ stop: { state: "quiesced", ownerActivation: "act-old", generation: 2, closedAt: 2_000 } }))).toMatchObject({
      allowed: false,
      stopReason: "stop-proof-binding",
    })
    expect(recoveryGate(input({ stop: { state: "quiesced", ownerActivation: "act-old", generation: 1, closedAt: null } }))).toMatchObject({
      allowed: false,
      stopReason: "stop-proof-unclosed",
    })
  })

  test("open attempts, receipts or another unresolved task for the session block recovery", () => {
    expect(recoveryGate(input({ taskAttemptOpen: true }))).toMatchObject({
      allowed: false,
      stopReason: "pending-attempt",
    })
    expect(recoveryGate(input({ sessionUnresolved: true }))).toMatchObject({
      allowed: false,
      stopReason: "session-unresolved",
    })
  })

  test("resume refuses an uncleared or expired reported wait, while alert transfer-only is separately blocked", () => {
    const wait = {
      waitID: "wait-1",
      waitKind: "human" as const,
      waitFor: "a reply",
      reason: "waiting for the user",
      reference: "ref-1",
      at: 1_000,
    }
    const open = task({ watchState: "paused", reportedWaits: [wait] })
    expect(
      recoveryGate(input({ task: open, intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: false, stopReason: "reported-wait-open" })
    const expired = task({
      watchState: "paused",
      reportedWaits: [{ ...wait, waitUntil: 1_500 }],
    })
    expect(
      recoveryGate(input({ task: expired, intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: false, stopReason: "reported-wait-open" })
    const cleared = task({
      watchState: "paused",
      reportedWaits: [{ ...wait, clearedAt: 2_000, clearEvidence: "reply arrived" }],
    })
    expect(
      recoveryGate(input({ task: cleared, intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: true, resultingWatchState: "active" })
    expect(
      recoveryGate(input({ task: open, intent: "transfer-only" })),
    ).toMatchObject({ allowed: false, stopReason: "wait-ownership-unverified" })
  })

  test("same-owner resume is paused-only, while cross-owner resume keeps the baseline rules", () => {
    const paused = task({ watchState: "paused" })
    expect(
      recoveryGate(
        input({ task: paused, intent: "resume-monitoring", newOwnerActivation: "act-old" }),
      ),
    ).toMatchObject({ allowed: true, resultingWatchState: "active" })
    expect(
      recoveryGate(
        input({
          task: task({ watchState: "active" }),
          intent: "resume-monitoring",
          newOwnerActivation: "act-old",
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "resume-active" })
    expect(
      recoveryGate(
        input({ task: paused, intent: "transfer-only", newOwnerActivation: "act-old" }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "new-owner-same" })
    expect(
      recoveryGate(input({ task: paused, intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: true, resultingWatchState: "active" })
    expect(
      recoveryGate(input({ task: task({ watchState: "active" }), intent: "resume-monitoring" })),
    ).toMatchObject({ allowed: true, resultingWatchState: "active" })
  })

  test("the new owner must be explicit, different and the same target/scope", () => {
    expect(recoveryGate(input({ newOwnerActivation: "" }))).toMatchObject({
      allowed: false,
      stopReason: "new-owner-invalid",
    })
    expect(recoveryGate(input({ newOwnerActivation: "act-old" }))).toMatchObject({
      allowed: false,
      stopReason: "new-owner-same",
    })
    expect(recoveryGate(input({ targetSessionID: "ses_other" }))).toMatchObject({
      allowed: false,
      stopReason: "target-mismatch",
    })
    const limited = { mode: "limited-correction" as const, deployment: "single-host-same-location" as const }
    expect(recoveryGate(input({ ...limited, directory: null }))).toMatchObject({
      allowed: false,
      stopReason: "location-unknown",
    })
    expect(recoveryGate(input({ ...limited, host: host({ location: "/tmp/other" }) }))).toMatchObject({
      allowed: false,
      stopReason: "location-mismatch",
    })
    expect(recoveryGate(input({ ...limited, peerScope: null }))).toMatchObject({
      allowed: false,
      stopReason: "scope-unknown",
    })
    expect(recoveryGate(input({ ...limited, host: host({ peerScope: "other" }) }))).toMatchObject({
      allowed: false,
      stopReason: "scope-mismatch",
    })
  })

  test("limited recovery requires deployment, a verified host contract and continuity", () => {
    expect(recoveryGate(input({ mode: "limited-correction" }))).toMatchObject({
      allowed: false,
      stopReason: "deployment-required",
    })
    expect(
      recoveryGate(input({ mode: "limited-correction", deployment: "single-host-same-location" })),
    ).toMatchObject({ allowed: true })
    expect(
      recoveryGate(
        input({
          mode: "limited-correction",
          deployment: "single-host-same-location",
          host: host({ contractVersion: null }),
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "host-contract-missing" })
    expect(
      recoveryGate(
        input({
          mode: "limited-correction",
          deployment: "single-host-same-location",
          host: host({ trusted: false }),
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "host-untrusted" })
    expect(
      recoveryGate(
        input({
          mode: "limited-correction",
          deployment: "single-host-same-location",
          host: host({ gap: true }),
        }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "host-gap" })
  })

  test("a changed/reused recovery terms digest is refused", () => {
    expect(
      recoveryGate(
        input({ intent: "resume-monitoring", termsDigest: "old", expectedTermsDigest: "new" }),
      ),
    ).toMatchObject({ allowed: false, stopReason: "terms-mismatch" })
  })

  test("only the two modes and two intents are accepted and there is no force/consent input", () => {
    expect(readRecoveryMode("alert")).toEqual({ ok: true, value: "alert" })
    expect(readRecoveryMode("limited-correction")).toEqual({ ok: true, value: "limited-correction" })
    expect(readRecoveryMode("force")).toEqual({ ok: false, reason: "mode must be alert or limited-correction" })
    expect(readRecoveryIntent("transfer-only")).toEqual({ ok: true, value: "transfer-only" })
    expect(readRecoveryIntent("resume-monitoring")).toEqual({ ok: true, value: "resume-monitoring" })
    expect(readRecoveryIntent("force")).toEqual({
      ok: false,
      reason: "intent must be transfer-only or resume-monitoring",
    })
  })

  test("the terms digest binds the task, old/new owners, versions, scope, mode, deployment and stop closure", () => {
    const base = {
      taskID: "task-a",
      oldOwnerActivation: "act-old",
      oldGeneration: 1,
      expectedTaskVersion: 3,
      newOwnerActivation: "act-new",
      targetSessionID: "ses_a",
      directory: "/tmp/project",
      peerScope: "default",
      mode: "alert" as const,
      intent: "transfer-only" as const,
      deployment: null,
      stopClosedAt: 2_000,
      hostContractVersion: null,
      hostBootID: null,
      hostIncarnation: null,
      hostRevision: null,
      hostInboxFrontier: null,
      hostInboxOrdinal: null,
      hostInboxCoverage: null,
    }
    const digest = recoveryTermsDigest(base)
    expect(digest).toBe(recoveryTermsDigest({ ...base }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, oldOwnerActivation: "act-other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, newOwnerActivation: "act-other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, expectedTaskVersion: 4 }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, directory: "/tmp/other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, mode: "limited-correction" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, intent: "resume-monitoring" }))
    expect(digest).not.toBe(
      recoveryTermsDigest({ ...base, hostContractVersion: 1, hostBootID: "boot-1" }),
    )
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, hostInboxFrontier: 9 }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, hostInboxCoverage: "exact" }))
    // Alert has no fence, so an ordinal is not part of its digest and cannot
    // silently change a schema-12 alert challenge hash.
    expect(digest).toBe(recoveryTermsDigest({ ...base, hostInboxOrdinal: 3 }))
    const limited = {
      ...base,
      mode: "limited-correction" as const,
      deployment: "single-host-same-location" as const,
      hostContractVersion: 1,
      hostBootID: "boot-1",
      hostIncarnation: "inc-1",
      hostRevision: 5,
      hostInboxFrontier: 7,
      hostInboxOrdinal: 8,
      hostInboxCoverage: "exact" as const,
    }
    expect(recoveryTermsDigest(limited)).not.toBe(
      recoveryTermsDigest({ ...limited, hostInboxOrdinal: 9 }),
    )
    expect(WATCH_RECOVERY_TERMS).toContain("same task")
    expect(WATCH_RECOVERY_TERMS).toContain("no force")
    expect(WATCH_RECOVERY_TERMS).toContain("transfer-only")
  })
  test("the host fence requires a non-negative safe ordinal; audit rows alone may carry null", () => {
    const base = {
      contractVersion: 1,
      bootID: "boot-1",
      incarnation: "inc-1",
      revision: 5,
      inboxFrontier: 7,
      inboxCoverage: "exact",
    } as const
    expect(readRecoveryHostFence({ ...base, inboxOrdinal: 0 })).toEqual({
      ok: true,
      value: { ...base, inboxOrdinal: 0 },
    })
    expect(readRecoveryHostFence({ ...base, inboxOrdinal: 8 })).toMatchObject({
      ok: true,
      value: { inboxOrdinal: 8 },
    })
    for (const inboxOrdinal of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined, "8"]) {
      expect(readRecoveryHostFence({ ...base, inboxOrdinal }), String(inboxOrdinal)).toMatchObject({
        ok: false,
      })
    }
    expect(readRecoveryHostFence({ ...base, inboxOrdinal: 8, inboxCoverage: "live" })).toMatchObject({
      ok: false,
    })
    expect(readRecoveryAuditHostFence({ ...base, inboxOrdinal: null })).toEqual({
      ok: true,
      value: { ...base, inboxOrdinal: null },
    })
    expect(readRecoveryAuditHostFence({ ...base, inboxOrdinal: 8 })).toMatchObject({
      ok: true,
      value: { inboxOrdinal: 8 },
    })
    expect(readRecoveryAuditHostFence({ ...base, inboxOrdinal: -1 })).toMatchObject({ ok: false })
  })

  test("delegated and cascade terms bind the persisted ordinal", () => {
    const fence = {
      contractVersion: 1,
      bootID: "boot-1",
      incarnation: "inc-1",
      revision: 5,
      inboxFrontier: 7,
      inboxOrdinal: 8,
      inboxCoverage: "exact",
    } as const
    const delegated = {
      childTaskID: "task-child",
      oldOwnerActivation: "act-old",
      oldGeneration: 1,
      expectedChildVersion: 3,
      parentTaskID: "task-parent",
      parentOwnerActivation: "act-new",
      parentGeneration: 2,
      expectedParentVersion: 4,
      newOwnerActivation: "act-new",
      sourceGrantID: "grant-1",
      sourceGrantVersion: 1,
      targetSessionID: "ses_child",
      directory: "/tmp/project",
      peerScope: "default",
      mode: "limited-correction" as const,
      intent: "transfer-only" as const,
      deployment: "single-host-same-location" as const,
      stopClosedAt: 2_000,
      hostFence: fence,
    }
    expect(delegatedRecoveryTermsDigest(delegated)).not.toBe(
      delegatedRecoveryTermsDigest({ ...delegated, hostFence: { ...fence, inboxOrdinal: 9 } }),
    )
    const cascade = {
      parentTaskID: "task-parent",
      oldOwnerActivation: "act-old",
      oldGeneration: 1,
      expectedParentVersion: 4,
      newOwnerActivation: "act-new",
      targetSessionID: "ses_parent",
      directory: "/tmp/project",
      peerScope: "default",
      mode: "limited-correction" as const,
      intent: "transfer-only" as const,
      deployment: "single-host-same-location" as const,
      parentStopClosedAt: 2_000,
      children: [],
      sourceGrants: [],
      hostFence: fence,
    }
    expect(parentCascadeTermsDigest(cascade)).not.toBe(
      parentCascadeTermsDigest({ ...cascade, hostFence: { ...fence, inboxOrdinal: 9 } }),
    )
  })

})
