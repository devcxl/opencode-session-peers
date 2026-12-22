import { describe, expect, test } from "bun:test"

import {
  CORRECTION_UNAVAILABLE_REASON,
  MANUAL_CORRECTION_UNAVAILABLE_REASON,
  RECOVERY_UNAVAILABLE_REASON,
  SAFETY_PAUSE_UNAVAILABLE_REASON,
  TRANSFER_UNAVAILABLE_REASON,
  type WatchAlertRecord,
} from "../src/domain/watch.ts"
import type { WatchPayload } from "../src/rpc.ts"
import { watchAlertView, watchCapability, watchControls } from "../src/watch/view.ts"
import { readWatchCapabilityView } from "../src/watch/contract.ts"
import { capabilityNotes } from "../src/tui/watch-capability.ts"

function payload(capability: WatchPayload["capability"]): WatchPayload {
  return {
    enabled: true,
    ledger: {
      available: true,
      reason: null,
      sqliteVersion: "3.51.3",
      journalMode: "wal",
      synchronous: 2,
      busyTimeoutMs: 1_000,
      appVersion: "2.3.0",
      platform: "linux",
      arch: "x64",
    },
    task: null,
    capability,
    controls: watchControls(null),
    observation: null,
    activity: null,
    alerts: {
      items: [],
      unread: 0,
      total: 0,
      active: 0,
      truncated: false,
      available: true,
      reason: null,
    },
    failure: null,
  }
}

describe("watch capability text", () => {
  test("direct-child support is not a grant or a verified correction runtime", () => {
    const capability = watchCapability()
    expect(capability.delegation).toBe("direct-child")
    expect(capability.delegationReason).toContain("controlled")
    expect(capability.delegationReason).toContain("parentID")
    expect(capability.delegationReason).toContain("scope")
    expect(capability.delegationReason).toContain("does not grant")
    expect(capability.correction).toBe("unavailable")
    expect(readWatchCapabilityView(capability)).toEqual(capability)
    expect(readWatchCapabilityView({ ...capability, delegation: "all-descendants" })).toBeUndefined()
    expect(readWatchCapabilityView({ ...capability, delegation: "unavailable" })?.delegation).toBe("unavailable")
  })

  test("bounded correction is derived from the task gate, never from the selected mode", () => {
    const unavailable = watchCapability("limited-correction", "unavailable")
    const ready = watchCapability("limited-correction", "ready")
    expect(unavailable.correction).toBe("unavailable")
    expect(unavailable.correctionReason).toBe(CORRECTION_UNAVAILABLE_REASON)
    expect(unavailable.correctionReason).toContain("runtime/protocol")
    expect(ready.correction).toBe("bounded")
    expect(ready.correctionReason).toContain("up to three permanent automatic attempts")
    expect(ready.correctionReason).toContain("Manual correction")
    expect(watchCapability("alert", "ready").correction).toBe("bounded")
    expect(watchControls(null).correction).toMatchObject({
      enabled: false,
      reason: MANUAL_CORRECTION_UNAVAILABLE_REASON,
    })
  })

  test("recovery, transfer and safety pause reasons qualify direct denial and the read-only review", () => {
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("new result reference")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("does not resume")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("separate controlled recovery")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("verified fresh observation baseline")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("refuses alert-mode transfer-only")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("read-only")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("Direct/model-facing")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("controlled recovery review")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("refuses alert-mode transfer-only prepare and confirm")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("no trusted wait-ownership proof")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("read-only")
    expect(TRANSFER_UNAVAILABLE_REASON).toContain("there is no force or clear-unknown control")
    expect(TRANSFER_UNAVAILABLE_REASON).not.toContain("does not force takeover")
    expect(TRANSFER_UNAVAILABLE_REASON).not.toContain("not implemented")
    expect(RECOVERY_UNAVAILABLE_REASON).toContain("no force, clear-unknown control")
    expect(RECOVERY_UNAVAILABLE_REASON).not.toContain("not implemented")
    expect(CORRECTION_UNAVAILABLE_REASON).not.toContain("transfer remain unavailable")
    expect(SAFETY_PAUSE_UNAVAILABLE_REASON).toContain("displayed")
    expect(SAFETY_PAUSE_UNAVAILABLE_REASON).toContain("ownership takeover")
    expect(SAFETY_PAUSE_UNAVAILABLE_REASON).toContain("read-only")
    expect(SAFETY_PAUSE_UNAVAILABLE_REASON).toContain("no trusted wait-ownership proof")
    expect(SAFETY_PAUSE_UNAVAILABLE_REASON).not.toContain("not implemented")
  })

  test("actual capability notes distinguish direct denial from the controlled recovery review", () => {
    const capability = watchCapability()
    expect(capability.transfer).toBe("unavailable")
    expect(capability.recovery).toBe("unavailable")
    expect(capability.safetyPause).toBe("unavailable")
    expect(watchControls(null).transfer).toMatchObject({
      enabled: false,
      reason: TRANSFER_UNAVAILABLE_REASON,
    })
    expect(watchControls(null).resume).toMatchObject({
      enabled: false,
      reason: RECOVERY_UNAVAILABLE_REASON,
    })
    const notes = capabilityNotes(payload(capability), false).join("\n")
    expect(notes).toContain("Direct/model-facing ownership transfer: unavailable")
    expect(notes).toContain("Direct/model-facing supervision resume: unavailable")
    expect(notes).toContain("Automatic safety-pause takeover: unavailable")
    expect(notes).toContain("separate controlled recovery")
    expect(notes).toContain("refuses alert-mode transfer-only prepare and confirm")
    expect(notes).toContain("no trusted wait-ownership proof")
    expect(notes).toContain("read-only")
    expect(notes).toContain("there is no force or clear-unknown control")
    expect(notes).not.toContain("does not force takeover")
    expect(notes).toContain("verified fresh observation baseline")
    expect(notes).not.toContain("ownership transfer is not implemented")
    expect(notes).not.toContain("quiescence proof are not implemented")
    expect(notes).not.toContain("safety pause is not implemented")
  })

  test("bounded correction keeps direct transfer unavailable without claiming it does not exist", () => {
    const capability = watchCapability("limited-correction", "ready")
    expect(capability.correctionReason).toContain("up to three permanent automatic attempts")
    const notes = capabilityNotes(payload(capability), false).join("\n")
    expect(notes).toContain("Direct/model-facing ownership transfer: unavailable")
    expect(notes).toContain("separate controlled recovery")
    expect(notes).not.toContain("transfer remain unavailable")
  })

  test("an alert next step limits the restriction to the alert control itself", () => {
    const alert: WatchAlertRecord = {
      alertID: "alert_notice",
      taskID: "task_notice",
      dedupeKey: "idle:task_notice",
      kind: "idle",
      state: "unread",
      summary: "The target has looked idle.",
      reason: "Sustained idle past the configured window.",
      firstAt: 1_000,
      updatedAt: 2_000,
    }
    const view = watchAlertView(alert)
    expect(view.nextStep).toContain("inspection and acknowledgement only")
    expect(view.nextStep).toContain("it does not correct or resume the task")
    expect(view.nextStep).toContain("runtime and task gates")
    expect(view.nextStep).toContain("recovery review is read-only in this build")
    expect(view.nextStep).not.toContain("this build cannot correct or resume")
    expect(view.nextStep).not.toContain("manual correction")
    expect(view.nextStep).not.toContain("will correct")
  })
})
