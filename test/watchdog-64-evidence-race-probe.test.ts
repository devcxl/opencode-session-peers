/**
 * Focused barriers/verdict tests for the W6 permission-read race probe.
 */

import { describe, expect, test } from "bun:test"

import {
  classifyEvidenceRace,
  shouldPausePermissionRound,
} from "../scripts/research/watchdog-64/evidence-race-facts.ts"

describe("the permission-read barrier", () => {
  test("pauses only on the armed session's second empty read", () => {
    expect(shouldPausePermissionRound({ armed: true, sessionMatches: true, readIndex: 2, pending: 0 })).toBe(true)
    expect(shouldPausePermissionRound({ armed: true, sessionMatches: true, readIndex: 1, pending: 0 })).toBe(false)
    expect(shouldPausePermissionRound({ armed: true, sessionMatches: true, readIndex: 2, pending: 1 })).toBe(false)
    expect(shouldPausePermissionRound({ armed: false, sessionMatches: true, readIndex: 2, pending: 0 })).toBe(false)
    expect(shouldPausePermissionRound({ armed: true, sessionMatches: false, readIndex: 2, pending: 0 })).toBe(false)
  })
})

describe("the evidence-race verdict", () => {
  test("stable with a pending permission is a reproduced gap, never a reliability pass", () => {
    const result = classifyEvidenceRace({
      kind: "stable",
      reason: null,
      secondEmpty: true,
      pendingAfter: true,
    })
    expect(result.verdict).toBe("stable-while-pending")
    expect(result.gapReproduced).toBe(true)
    expect(result.reliabilityClaim).toBe(false)
  })

  test("typed permission-pending is a falsification", () => {
    const result = classifyEvidenceRace({
      kind: "missing",
      reason: "permission-pending",
      secondEmpty: true,
      pendingAfter: true,
    })
    expect(result.verdict).toBe("permission-pending")
    expect(result.gapReproduced).toBe(false)
    expect(result.reliabilityClaim).toBe(false)
  })

  test("snapshot-mismatch and other missing reasons are not stable", () => {
    expect(
      classifyEvidenceRace({
        kind: "missing",
        reason: "snapshot-mismatch",
        secondEmpty: true,
        pendingAfter: true,
      }).verdict,
    ).toBe("snapshot-mismatch")
    expect(
      classifyEvidenceRace({
        kind: "missing",
        reason: "coverage-not-exact",
        secondEmpty: true,
        pendingAfter: true,
      }).verdict,
    ).toBe("other-missing")
  })

  test("an invalid race setup is inconclusive, even if the evidence says stable", () => {
    expect(
      classifyEvidenceRace({
        kind: "stable",
        reason: null,
        secondEmpty: false,
        pendingAfter: true,
      }).verdict,
    ).toBe("inconclusive")
    expect(
      classifyEvidenceRace({
        kind: "stable",
        reason: null,
        secondEmpty: true,
        pendingAfter: false,
      }).verdict,
    ).toBe("inconclusive")
  })
})
