/**
 * Offline W10 scaffold/verdict tests. No host, artifact or report is created.
 */

import { describe, expect, test } from "bun:test"

import {
  FORM_GUARD_ARTIFACT,
  FORM_GUARD_ARTIFACT_NOT_PINNED,
  FORM_GUARD_PREVIOUS,
  FORM_GUARD_SOURCE_SNAPSHOTS,
  artifactPinIssue,
  candidateArtifactIssue,
} from "../scripts/research/watchdog/64/form-guard-artifact.ts"
import type { FormGuardDbFacts } from "../scripts/research/watchdog/64/form-guard-db.ts"
import {
  classifyFormGuard,
  confirmedFormGuardAdmissions,
  type W10ExperimentFacts,
} from "../scripts/research/watchdog/64/form-guard-verdict.ts"
import {
  formGuardScaffoldStatus,
  FORM_GUARD_DRIVER_READY,
  FORM_GUARD_PLANNED_STEPS,
} from "../scripts/research/watchdog/64/form-guard-runner.ts"
import { runFormGuardProbe } from "../scripts/research/watchdog/64/form-guard-driver.ts"
import type {
  FormGuardAdmit,
  FormGuardCapability,
  FormGuardPromote,
  FormGuardRead,
} from "../scripts/research/watchdog/64/form-guard-contract.ts"

const CAPABILITY: FormGuardCapability = {
  version: 2,
  scope: "participating-permission+form",
  assumption: "participating-writers-assumption",
  productionEligible: false,
  researchOnly: true,
}
const RESEARCH = "ses_research"
const FOREIGN = "ses_foreign"
const FORM = "ses_form"
const INBOX = "msg_w10"
const DIRECTORY = "/tmp/opencode/w10"

function read(overrides: Partial<FormGuardRead> = {}): FormGuardRead {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: RESEARCH,
    status: "ok",
    guard: "valid",
    permission: "none",
    form: "none",
    global: "none",
    inboxPending: 0,
    markers: 0,
    guardVersion: 2,
    permissionOpenCount: 0,
    generation: 0,
    ...overrides,
  }
}

function admit(overrides: Partial<FormGuardAdmit> = {}): FormGuardAdmit {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: RESEARCH,
    status: "admitted",
    inboxID: INBOX,
    ...overrides,
  }
}

function promote(overrides: Partial<FormGuardPromote> = {}): FormGuardPromote {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: FORM,
    status: "delivered",
    promoted: 1,
    ...overrides,
  }
}

const dbPending = (overrides: Partial<FormGuardDbFacts> = {}): FormGuardDbFacts => ({
  snapshot: "single-read-only-transaction",
  messageIDCount: 0,
  textCount: 0,
  inboxRows: 1,
  markerRows: 1,
  requirementRows: 1,
  formGuardRow: true,
  formGuardVersion: 2,
  formGuardCoverage: "participating-permission+form",
  formGuardPermissionOpenCount: 0,
  researchGuardRow: true,
  researchGuardVersion: 2,
  researchGuardCoverage: "participating-permission+form",
  researchGuardPermissionOpenCount: 0,
  foreignGuardRow: false,
  permissionOpenRows: 0,
  formOpenRows: 1,
  globalFormOpenRows: 0,
  ...overrides,
})

const dbFinal = (overrides: Partial<FormGuardDbFacts> = {}): FormGuardDbFacts => ({
  snapshot: "single-read-only-transaction",
  messageIDCount: 1,
  textCount: 1,
  inboxRows: 0,
  markerRows: 0,
  requirementRows: 0,
  formGuardRow: true,
  formGuardVersion: 2,
  formGuardCoverage: "participating-permission+form",
  formGuardPermissionOpenCount: 0,
  researchGuardRow: true,
  researchGuardVersion: 2,
  researchGuardCoverage: "participating-permission+form",
  researchGuardPermissionOpenCount: 0,
  foreignGuardRow: false,
  permissionOpenRows: 0,
  formOpenRows: 0,
  globalFormOpenRows: 0,
  ...overrides,
})

function facts(overrides: Partial<W10ExperimentFacts> = {}): W10ExperimentFacts {
  return {
    artifactPinned: true,
    artifactIssue: null,
    seamAvailable: true,
    capability: CAPABILITY,
    createdCapability: CAPABILITY,
    formCreatedCapability: CAPABILITY,
    expectedDirectory: DIRECTORY,
    publicDirectory: DIRECTORY,
    foreignDirectory: DIRECTORY,
    formDirectory: DIRECTORY,
    researchSessionID: RESEARCH,
    foreignSessionID: FOREIGN,
    formSessionID: FORM,
    initialRead: read(),
    foreign: {
      read: read({
        sessionID: FOREIGN,
        status: "unknown",
        guard: "missing",
        permission: "unsupported",
        form: "unsupported",
        global: "unsupported",
        inboxPending: null,
        markers: null,
        reason: "not-research-session",
      }),
      admit: admit({
        sessionID: FOREIGN,
        status: "unknown",
        inboxID: undefined,
        reason: "not-research-session",
      }),
      guardRow: false,
    },
    permissionPending: {
      listed: true,
      listedAfter: true,
      read: read({ permission: "pending", permissionOpenCount: 1 }),
      readAfterAdmit: read({ permission: "pending", permissionOpenCount: 1 }),
      admit: admit({ status: "blocked", inboxID: undefined, reason: "wait-pending" }),
    },
    formPending: {
      listed: true,
      listedAfter: true,
      read: read({
        sessionID: FORM,
        form: "pending",
        inboxPending: 0,
        markers: 0,
      }),
      readAfterAdmit: read({
        sessionID: FORM,
        form: "pending",
        inboxPending: 0,
        markers: 0,
      }),
      admit: admit({ sessionID: FORM, status: "blocked", inboxID: undefined, reason: "wait-pending" }),
      inboxPending: 0,
      markers: 0,
    },
    formCancelledAdmission: {
      result: admit({ sessionID: FORM }),
      read: read({ sessionID: FORM, inboxPending: 1, markers: 1 }),
      publicInbox: 1,
      publicInboxItem: { id: INBOX, type: "user", delivery: "queue" },
    },
    newFormPending: {
      read: read({ sessionID: FORM, form: "pending", inboxPending: 1, markers: 1 }),
      promote: promote({ status: "blocked", promoted: undefined, reason: "delivery-blocked" }),
      publicInbox: 1,
      publicInboxItem: { id: INBOX, type: "user", delivery: "queue" },
      db: dbPending(),
    },
    formCancelledDelivery: {
      result: promote(),
      read: read({ sessionID: FORM, inboxPending: 0, markers: 0 }),
      publicInbox: 0,
      publicInboxItem: null,
      db: dbFinal(),
    },
    global: {
      attempted: true,
      observed: true,
      listedBefore: true,
      cancelled: true,
      stillPending: true,
      publicInboxBefore: 0,
      publicInboxAfter: 0,
      read: read({
        status: "unknown",
        global: "pending",
        inboxPending: null,
        markers: null,
      }),
      admit: admit({ status: "blocked", inboxID: undefined, reason: "guard-unknown" }),
    },
    cleanup: {
      candidateStopped: true,
      candidatePortClosed: true,
      previousStarted: true,
      previousStopped: true,
      previousPortClosed: true,
      liveUntouched: true,
      artifactsUnchanged: true,
    },
    failure: null,
    ...overrides,
  }
}

describe("the W10 artifact/scaffold fail-closed state", () => {
  test("the static .5 pin is exact, but a missing pin still refuses", () => {
    expect(FORM_GUARD_ARTIFACT.absolutePath).toContain("dist-watchdog-lifecycle-permission-v5-w5")
    expect(FORM_GUARD_ARTIFACT.sha256).toBe(
      "6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801",
    )
    expect(FORM_GUARD_ARTIFACT.versionOutput).toBe("opencode v2.3.0-watchdog-lifecycle-permission.5")
    expect(FORM_GUARD_ARTIFACT.version).toBe("2.3.0-watchdog-lifecycle-permission.5")
    expect(FORM_GUARD_ARTIFACT.channel).toBe("watchdog-lifecycle-permission5")
    expect(candidateArtifactIssue()).toBeNull()
    expect(candidateArtifactIssue(null)).toBe(FORM_GUARD_ARTIFACT_NOT_PINNED)
    expect(FORM_GUARD_SOURCE_SNAPSHOTS).toEqual(["91dd9b8", "7d2456b"])
    expect(FORM_GUARD_PREVIOUS.w9.sha256).toBe(
      "b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831",
    )
    expect(FORM_GUARD_PREVIOUS.w8.sha256).toBe(
      "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
    )
    expect(FORM_GUARD_PREVIOUS.frozen.sha256).toBe(
      "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
    )

    const noPin = formGuardScaffoldStatus(null)
    expect(noPin).toMatchObject({
      ok: false,
      blocked: true,
      reason: "candidate-artifact-not-pinned",
      artifactPinned: false,
      artifactPin: null,
      productionEligible: false,
      claimsWholeHostClear: false,
      report: null,
    })
    const pinned = formGuardScaffoldStatus()
    expect(pinned).toMatchObject({
      ok: false,
      blocked: true,
      reason: FORM_GUARD_DRIVER_READY,
      artifactPinned: true,
      artifactPin: FORM_GUARD_ARTIFACT,
      productionEligible: false,
      claimsWholeHostClear: false,
      report: null,
    })
    expect(pinned.plannedSteps).toEqual(FORM_GUARD_PLANNED_STEPS)
    expect(pinned.plannedSteps.join(" ")).toContain("form pending")
  })

  test("hash and version mismatches remain refused", () => {
    expect(
      artifactPinIssue(FORM_GUARD_ARTIFACT, {
        sha256: "0".repeat(64),
        versionOutput: FORM_GUARD_ARTIFACT.versionOutput,
      }),
    ).toBe("artifact-hash-mismatch")
    expect(
      artifactPinIssue(FORM_GUARD_ARTIFACT, {
        sha256: FORM_GUARD_ARTIFACT.sha256,
        versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.4",
      }),
    ).toBe("artifact-version-mismatch")
    expect(
      artifactPinIssue(FORM_GUARD_ARTIFACT, {
        sha256: FORM_GUARD_ARTIFACT.sha256,
        versionOutput: FORM_GUARD_ARTIFACT.versionOutput,
      }),
    ).toBeNull()
    expect(
      artifactPinIssue(null, {
        sha256: FORM_GUARD_ARTIFACT.sha256,
        versionOutput: FORM_GUARD_ARTIFACT.versionOutput,
      }),
    ).toBe(FORM_GUARD_ARTIFACT_NOT_PINNED)
  })

  test("the driver refuses without confirmation and never starts a host in the offline test", async () => {
    const report = await runFormGuardProbe({})
    expect(report).toMatchObject({
      ok: false,
      blocked: true,
      reason: "confirmation-required",
      productionEligible: false,
      claimsWholeHostClear: false,
      report: null,
    })
  })

  test("a synthetic pin still leaves the scaffold blocked until the host driver exists", () => {
    const status = formGuardScaffoldStatus({
      absolutePath: "/tmp/opencode/synthetic",
      sha256: "0".repeat(64),
      versionOutput: "opencode v2.3.0-watchdog-lifecycle-permission.5",
      version: "2.3.0-watchdog-lifecycle-permission.5",
      channel: "watchdog-lifecycle-permission5",
    })
    expect(status.blocked).toBe(true)
    expect(status.reason).toBe(FORM_GUARD_DRIVER_READY)
    expect(status.artifactPinned).toBe(true)
    expect(status.report).toBeNull()
  })
})

describe("the W10 verdict scaffold", () => {
  test("a complete synthetic permission+form sequence is green with explicit non-claims", () => {
    const result = classifyFormGuard(facts())
    expect(result).toMatchObject({
      verdict: "verified-participating-permission-form-guard",
      green: true,
      productionEligible: false,
      claimsWholeHostClear: false,
      participatingScope: "participating-permission+form",
      globalFormCoverage: "observed",
      reason: null,
    })
    expect(confirmedFormGuardAdmissions(facts())).toBe(1)
  })

  test("unpinned artifact, missing seam, wrong capability or wrong session blocks/mismatches", () => {
    expect(classifyFormGuard(facts({ artifactPinned: false, artifactIssue: "candidate-artifact-not-pinned" })).verdict).toBe(
      "blocked",
    )
    expect(classifyFormGuard(facts({ seamAvailable: false })).verdict).toBe("blocked")
    expect(
      classifyFormGuard(facts({ artifactPinned: true, artifactIssue: "artifact-version-mismatch" })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ capability: { ...CAPABILITY, version: 1 } as unknown as FormGuardCapability })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ initialRead: read({ guardVersion: 1 }) })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ initialRead: read({ guardVersion: undefined }) })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ initialRead: read({ sessionID: FOREIGN }) })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ formDirectory: "/tmp/opencode/other" })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formPending: { ...facts().formPending, admit: admit({ sessionID: RESEARCH, status: "blocked", reason: "wait-pending" }) },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCreatedCapability: { ...CAPABILITY, version: 1 } as unknown as FormGuardCapability,
        }),
      ).green,
    ).toBe(false)
  })

  test("permission/form pending must block; cancel/admit and promote transitions must be exact", () => {
    expect(
      classifyFormGuard(
        facts({
          permissionPending: {
            ...facts().permissionPending,
            admit: admit({ status: "admitted" }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          permissionPending: {
            ...facts().permissionPending,
            listedAfter: false,
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          permissionPending: {
            ...facts().permissionPending,
            readAfterAdmit: read({ permission: "none", permissionOpenCount: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formPending: {
            ...facts().formPending,
            listedAfter: false,
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formPending: {
            ...facts().formPending,
            readAfterAdmit: read({ sessionID: FORM, form: "none", inboxPending: 0, markers: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formPending: { ...facts().formPending, admit: admit({ sessionID: FORM, status: "admitted" }) },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            result: admit({ sessionID: FORM, status: "unknown", reason: "unknown" }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            publicInboxItem: { id: "msg_other", type: "user", delivery: "queue" },
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            publicInboxItem: { id: INBOX, type: "user", delivery: "steer" as unknown as "queue" },
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          newFormPending: {
            ...facts().newFormPending,
            promote: promote({ status: "delivered", promoted: 1 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          newFormPending: { ...facts().newFormPending, db: dbPending({ messageIDCount: 1 }) },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          newFormPending: { ...facts().newFormPending, db: dbPending({ formGuardVersion: 1 }) },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          newFormPending: {
            ...facts().newFormPending,
            db: dbPending({ formGuardCoverage: "permission-only" }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCancelledDelivery: { ...facts().formCancelledDelivery, result: promote({ promoted: 0 }) },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          formCancelledDelivery: { ...facts().formCancelledDelivery, db: dbFinal({ textCount: 2 }) },
        }),
      ).green,
    ).toBe(false)
  })

  test("post-admission reads are bound to their own session and capability", () => {
    const wrongPermissionSession = classifyFormGuard(
      facts({
        permissionPending: {
          ...facts().permissionPending,
          readAfterAdmit: read({
            sessionID: FOREIGN,
            permission: "pending",
            permissionOpenCount: 1,
          }),
        },
      }),
    )
    expect(wrongPermissionSession.green).toBe(false)
    expect(wrongPermissionSession.verdict).toBe("mismatch")

    const wrongPermissionCapability = classifyFormGuard(
      facts({
        permissionPending: {
          ...facts().permissionPending,
          readAfterAdmit: read({
            permission: "pending",
            permissionOpenCount: 1,
            capability: { ...CAPABILITY, version: 1 } as unknown as FormGuardCapability,
          }),
        },
      }),
    )
    expect(wrongPermissionCapability.green).toBe(false)
    expect(wrongPermissionCapability.verdict).toBe("mismatch")

    const wrongFormSession = classifyFormGuard(
      facts({
        formPending: {
          ...facts().formPending,
          readAfterAdmit: read({ sessionID: RESEARCH, form: "pending", inboxPending: 0, markers: 0 }),
        },
      }),
    )
    expect(wrongFormSession.green).toBe(false)
    expect(wrongFormSession.verdict).toBe("mismatch")

    const wrongFormCapability = classifyFormGuard(
      facts({
        formPending: {
          ...facts().formPending,
          readAfterAdmit: read({
            sessionID: FORM,
            form: "pending",
            inboxPending: 0,
            markers: 0,
            capability: { ...CAPABILITY, productionEligible: true } as unknown as FormGuardCapability,
          }),
        },
      }),
    )
    expect(wrongFormCapability.green).toBe(false)
    expect(wrongFormCapability.verdict).toBe("mismatch")

    expect(
      classifyFormGuard(
        facts({
          permissionPending: {
            ...facts().permissionPending,
            read: read({ permission: "pending", permissionOpenCount: 1, guardVersion: 1 }),
          },
        }),
      ).green,
    ).toBe(false)
  })

  test("global cancel confirmation is part of the pure verdict", () => {
    const notCancelled = classifyFormGuard(
      facts({ global: { ...facts().global, cancelled: false } }),
    )
    expect(notCancelled.green).toBe(false)
    expect(notCancelled.verdict).toBe("mismatch")
    expect(notCancelled.globalFormCoverage).toBe("not-observed")
    expect(
      classifyFormGuard(facts({ global: { ...facts().global, cancelled: null } })).green,
    ).toBe(false)
  })

  test("global form coverage is not green when not observed, and an admitted global wait is mismatch", () => {
    expect(
      classifyFormGuard(
        facts({
          global: {
            ...facts().global,
            attempted: true,
            observed: false,
            listedBefore: false,
            cancelled: false,
            read: null,
            admit: null,
          },
        }),
      ).verdict,
    ).toBe("blocked")
    expect(
      classifyFormGuard(facts({ global: { ...facts().global, admit: admit({ status: "admitted" }) } })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(facts({ global: { ...facts().global, admit: null } })).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({
          global: {
            ...facts().global,
            read: read({ status: "ok", global: "pending", inboxPending: 0, markers: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({ global: { ...facts().global, stillPending: false } }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({ global: { ...facts().global, publicInboxAfter: 1 } }),
      ).green,
    ).toBe(false)
    expect(
      classifyFormGuard(
        facts({ global: { ...facts().global, admit: admit({ status: "blocked", reason: "host-error" }) } }),
      ).green,
    ).toBe(false)
    const wrongGlobalRead = classifyFormGuard(
      facts({
        global: {
          ...facts().global,
          read: read({ status: "unknown", global: "pending", sessionID: FORM, guardVersion: 2 }),
        },
      }),
    )
    expect(wrongGlobalRead.green).toBe(false)
    expect(wrongGlobalRead.globalFormCoverage).toBe("not-observed")
    const wrongGlobalAdmit = classifyFormGuard(
      facts({ global: { ...facts().global, admit: admit({ status: "blocked", reason: "host-error" }) } }),
    )
    expect(wrongGlobalAdmit.green).toBe(false)
    expect(wrongGlobalAdmit.globalFormCoverage).toBe("not-observed")
  })

  test("cleanup failure and failure facts are red; a not-started previous host is reported honestly", () => {
    for (const cleanup of [
      { ...facts().cleanup, candidateStopped: false },
      { ...facts().cleanup, candidatePortClosed: false },
      { ...facts().cleanup, previousStarted: true, previousStopped: false },
      { ...facts().cleanup, previousStarted: true, previousPortClosed: false },
      { ...facts().cleanup, previousStarted: false, previousStopped: true },
      { ...facts().cleanup, previousStarted: false, previousPortClosed: true },
      { ...facts().cleanup, liveUntouched: false },
      { ...facts().cleanup, artifactsUnchanged: false },
    ]) {
      const result = classifyFormGuard(facts({ cleanup }))
      expect(result.verdict).toBe("failed")
      expect(result.productionEligible).toBe(false)
      expect(result.claimsWholeHostClear).toBe(false)
    }
    expect(
      classifyFormGuard(
        facts({
          cleanup: {
            ...facts().cleanup,
            previousStarted: false,
            previousStopped: false,
            previousPortClosed: false,
          },
        }),
      ).green,
    ).toBe(true)
    expect(classifyFormGuard(facts({ failure: "scenario-error" })).verdict).toBe("failed")
  })

  test("confirmed admission counting includes every named admitted response, not only the final one", () => {
    expect(
      confirmedFormGuardAdmissions(
        facts({
          permissionPending: {
            ...facts().permissionPending,
            admit: admit({ sessionID: RESEARCH }),
          },
        }),
      ),
    ).toBe(2)
    expect(
      confirmedFormGuardAdmissions(
        facts({
          formPending: {
            ...facts().formPending,
            admit: admit({ sessionID: FORM }),
          },
        }),
      ),
    ).toBe(2)
    expect(
      confirmedFormGuardAdmissions(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            result: admit({ sessionID: FORM, status: "unknown", reason: "unknown" }),
          },
          permissionPending: {
            ...facts().permissionPending,
            admit: admit({ sessionID: RESEARCH, status: "unknown", reason: "unknown" }),
          },
        }),
      ),
    ).toBe(0)
  })

  test("confirmed admission counting ignores unknown/blocked and wrong-session responses", () => {
    expect(
      confirmedFormGuardAdmissions(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            result: admit({ sessionID: FORM, status: "unknown", reason: "unknown" }),
          },
        }),
      ),
    ).toBe(0)
    expect(
      confirmedFormGuardAdmissions(
        facts({
          foreign: {
            ...facts().foreign,
            admit: admit({ sessionID: FOREIGN }),
          },
        }),
      ),
    ).toBe(2)
    expect(
      confirmedFormGuardAdmissions(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            result: admit({ sessionID: RESEARCH }),
          },
        }),
      ),
    ).toBe(0)
    expect(
      confirmedFormGuardAdmissions(
        facts({
          formCancelledAdmission: {
            ...facts().formCancelledAdmission,
            result: admit({
              sessionID: FORM,
              capability: { ...CAPABILITY, productionEligible: true } as unknown as FormGuardCapability,
            }),
          },
        }),
      ),
    ).toBe(0)
  })
})
