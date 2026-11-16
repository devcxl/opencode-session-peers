/**
 * Pure responsibility-recovery gates. No host, ledger or model input is a
 * substitute for the persisted old quiescence proof and the explicit new owner.
 */

import { describe, expect, test } from "bun:test"

import type { WatchTaskRecord } from "../src/domain/watch.ts"
import {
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
  test("allows an ordinary alert-only transfer from a real quiesced old owner", () => {
    const result = recoveryGate(input())
    expect(result.allowed).toBe(true)
    expect(result.stopReason).toBeNull()
    expect(result.gates.every((gate) => gate.ok)).toBe(true)
  })

  test("allows a paused task but never resurrects an ended or completed one", () => {
    expect(recoveryGate(input({ task: task({ watchState: "paused" }) })).allowed).toBe(true)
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
    expect(recoveryGate(input({ directory: null }))).toMatchObject({
      allowed: false,
      stopReason: "location-unknown",
    })
    expect(recoveryGate(input({ host: host({ location: "/tmp/other" }) }))).toMatchObject({
      allowed: false,
      stopReason: "location-mismatch",
    })
    expect(recoveryGate(input({ peerScope: null }))).toMatchObject({
      allowed: false,
      stopReason: "scope-unknown",
    })
    expect(recoveryGate(input({ host: host({ peerScope: "other" }) }))).toMatchObject({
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
      recoveryGate(input({ termsDigest: "old", expectedTermsDigest: "new" })),
    ).toMatchObject({ allowed: false, stopReason: "terms-mismatch" })
  })

  test("only the two modes are accepted and there is no force/consent input", () => {
    expect(readRecoveryMode("alert")).toEqual({ ok: true, value: "alert" })
    expect(readRecoveryMode("limited-correction")).toEqual({ ok: true, value: "limited-correction" })
    expect(readRecoveryMode("force")).toEqual({ ok: false, reason: "mode must be alert or limited-correction" })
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
      deployment: null,
      stopClosedAt: 2_000,
    }
    const digest = recoveryTermsDigest(base)
    expect(digest).toBe(recoveryTermsDigest({ ...base }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, oldOwnerActivation: "act-other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, newOwnerActivation: "act-other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, expectedTaskVersion: 4 }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, directory: "/tmp/other" }))
    expect(digest).not.toBe(recoveryTermsDigest({ ...base, mode: "limited-correction" }))
    expect(WATCH_RECOVERY_TERMS).toContain("same task")
    expect(WATCH_RECOVERY_TERMS).toContain("no force")
  })
})
