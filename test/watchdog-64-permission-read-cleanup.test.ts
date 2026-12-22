/**
 * Offline decisions for the optional legacy negative's scratch tree. The tree
 * may be removed only after a confirmed process stop and port closure.
 */

import { describe, expect, test } from "bun:test"

import { decideLegacyScratchRemoval } from "../scripts/research/watchdog/64/permission-read-cleanup.ts"

const base = {
  hasScratch: true,
  unexpectedCapability: false,
  processStopped: true,
  portClosed: true,
} as const

describe("the legacy scratch removal decision", () => {
  test("removes only when the process is stopped and the port is closed", () => {
    expect(decideLegacyScratchRemoval(base)).toEqual({
      remove: true,
      reason: "stopped-and-port-closed",
    })
  })

  test("retains the tree when the process is not confirmed stopped", () => {
    expect(decideLegacyScratchRemoval({ ...base, processStopped: false })).toEqual({
      remove: false,
      reason: "process-not-stopped-retained",
    })
  })

  test("retains the tree when the port is still open, even if the process is gone", () => {
    expect(decideLegacyScratchRemoval({ ...base, portClosed: false })).toEqual({
      remove: false,
      reason: "port-open-retained",
    })
  })

  test("retains the tree when the unexpected capability is evidence", () => {
    expect(decideLegacyScratchRemoval({ ...base, unexpectedCapability: true })).toEqual({
      remove: false,
      reason: "unexpected-capability-retained",
    })
  })

  test("has nothing to remove when no scratch was created", () => {
    expect(decideLegacyScratchRemoval({ ...base, hasScratch: false })).toEqual({
      remove: false,
      reason: "no-scratch",
    })
  })
})
