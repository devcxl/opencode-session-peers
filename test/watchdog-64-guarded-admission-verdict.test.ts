/**
 * Offline W9 verdict/pin tests. No host or artifact is executed.
 */

import { describe, expect, test } from "bun:test"

import {
  GUARDED_ADMISSION_ARTIFACT,
  GUARDED_ADMISSION_FROZEN,
  GUARDED_ADMISSION_PREVIOUS,
  hashMatches,
  versionIssue,
} from "../scripts/research/watchdog/64/guarded-admission-artifact.ts"
import {
  GUARDED_ADMISSION_RPC_ID,
  type GuardCapability,
  type GuardedAdmit,
  type GuardedBlockedResponse,
  type GuardedHello,
  type GuardedPromote,
  type GuardedRead,
} from "../scripts/research/watchdog/64/guarded-admission-contract.ts"
import {
  classifyGuardedAdmission,
  confirmedGuardedAdmissions,
  type GuardedDbFacts,
  type W9ExperimentFacts,
} from "../scripts/research/watchdog/64/guarded-admission-verdict.ts"

const CAPABILITY: GuardCapability = {
  version: 1,
  scope: "permission-only",
  assumption: "participating-writers-assumption",
  productionEligible: false,
  researchOnly: true,
}
const SESSION = "ses_w9"
const FOREIGN = "ses_foreign"
const FORM = "ses_form"
const INBOX = "msg_w9"
const DIRECTORY = "/tmp/opencode/w9"

function read(overrides: Partial<GuardedRead> = {}): GuardedRead {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: SESSION,
    status: "ok",
    guard: "valid",
    permission: "none",
    inboxPending: 0,
    markers: 0,
    guardVersion: 1,
    permissionOpenCount: 0,
    generation: 0,
    ...overrides,
  }
}

function admit(overrides: Partial<GuardedAdmit> = {}): GuardedAdmit {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: SESSION,
    status: "admitted",
    inboxID: INBOX,
    ...overrides,
  }
}

function promote(overrides: Partial<GuardedPromote> = {}): GuardedPromote {
  return {
    ok: true,
    capability: CAPABILITY,
    sessionID: SESSION,
    status: "delivered",
    promoted: 1,
    ...overrides,
  }
}

const blocked = (blocked: "unsupported" | "not-research-session"): GuardedBlockedResponse => ({
  ok: false,
  blocked,
  capability: null,
})

const hello = (seamAvailable: boolean): GuardedHello => ({
  ok: true,
  rpcID: GUARDED_ADMISSION_RPC_ID,
  contractVersion: 1,
  seamAvailable,
  capability: seamAvailable ? CAPABILITY : null,
})

const db = (overrides: Partial<GuardedDbFacts> = {}): GuardedDbFacts => ({
  snapshot: "single-read-only-transaction",
  messageIDCount: 1,
  textCount: 1,
  inboxRows: 0,
  markerRows: 0,
  guardRow: true,
  guardPermissionOpenCount: 0,
  foreignGuardRow: false,
  permissionOpenRows: 0,
  ...overrides,
})

function facts(overrides: Partial<W9ExperimentFacts> = {}): W9ExperimentFacts {
  return {
    seamAvailable: true,
    capability: CAPABILITY,
    createdCapability: CAPABILITY,
    expectedDirectory: DIRECTORY,
    researchSessionID: SESSION,
    publicDirectory: DIRECTORY,
    initialRead: read(),
    foreign: {
      sessionID: FOREIGN,
      read: read({
        sessionID: FOREIGN,
        status: "unknown",
        guard: "missing",
        permission: "unsupported",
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
    pendingOne: {
      listed: true,
      admit: admit({ status: "blocked", inboxID: undefined, reason: "permission-pending" }),
      read: read({ permission: "pending", permissionOpenCount: 1 }),
      rejected: true,
      afterReject: read(),
    },
    admission: {
      result: admit(),
      read: read({ inboxPending: 1, markers: 1 }),
      publicInbox: 1,
    },
    pendingTwo: {
      listed: true,
      promote: promote({ status: "blocked", promoted: undefined, reason: "delivery-blocked" }),
      read: read({ permission: "pending", permissionOpenCount: 1, inboxPending: 1, markers: 1 }),
      publicInbox: 1,
      messageIDCount: 0,
      markerRows: 1,
      rejected: true,
    },
    delivery: {
      result: promote(),
      read: read({ inboxPending: 0, markers: 0 }),
      publicInbox: 0,
      db: db(),
    },
    form: {
      sessionID: FORM,
      createdCapability: CAPABILITY,
      pending: true,
      listed: true,
      admission: admit({ sessionID: FORM, inboxID: "msg_form_w9" }),
      publicInbox: 1,
      stillPending: true,
      read: read({ sessionID: FORM }),
    },
    previous: {
      started: true,
      failure: null,
      hello: hello(false),
      create: blocked("unsupported"),
      read: blocked("unsupported"),
    },
    cleanup: {
      candidateStopped: true,
      candidatePortClosed: true,
      previousStopped: true,
      previousPortClosed: true,
      liveUntouched: true,
      artifactsUnchanged: true,
    },
    failure: null,
    ...overrides,
  }
}

describe("the W9 research artifact pin", () => {
  test("the .4, .3 and frozen paths, hashes and versions are fixed", () => {
    expect(GUARDED_ADMISSION_ARTIFACT.absolutePath).toContain("dist-watchdog-lifecycle-permission-v4-w5")
    expect(GUARDED_ADMISSION_ARTIFACT.sha256).toBe(
      "b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831",
    )
    expect(GUARDED_ADMISSION_ARTIFACT.version).toBe("2.3.0-watchdog-lifecycle-permission.4")
    expect(GUARDED_ADMISSION_ARTIFACT.channel).toBe("watchdog-lifecycle-permission4")
    expect(GUARDED_ADMISSION_PREVIOUS.sha256).toBe(
      "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
    )
    expect(GUARDED_ADMISSION_FROZEN.sha256).toBe(
      "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
    )
  })

  test("only the exact version and hash match", () => {
    expect(versionIssue(GUARDED_ADMISSION_ARTIFACT.versionOutput, GUARDED_ADMISSION_ARTIFACT.versionOutput)).toBeUndefined()
    expect(versionIssue("opencode v2.3.0-watchdog-lifecycle-permission.3", GUARDED_ADMISSION_ARTIFACT.versionOutput)).toContain(
      "expected",
    )
    expect(hashMatches(GUARDED_ADMISSION_ARTIFACT.sha256, GUARDED_ADMISSION_ARTIFACT.sha256)).toBe(true)
    expect(hashMatches(GUARDED_ADMISSION_PREVIOUS.sha256, GUARDED_ADMISSION_ARTIFACT.sha256)).toBe(false)
  })
})

describe("the W9 verdict", () => {
  test("a complete participating permission-guard run is green with explicit non-claims", () => {
    const result = classifyGuardedAdmission(facts())
    expect(result.verdict).toBe("verified-participating-permission-guard")
    expect(result.green).toBe(true)
    expect(result.blocked).toBe(false)
    expect(result.productionEligible).toBe(false)
    expect(result.claimsWholeHostClear).toBe(false)
    expect(result.participatingScope).toBe("permission-only")
    expect(result.formWaitCoverage).toBe("observed-uncovered")
    expect(result.reason).toBeNull()
  })

  test("missing seam, bad capability or a non-research foreign session is not green", () => {
    expect(classifyGuardedAdmission(facts({ seamAvailable: false })).verdict).toBe("blocked")
    expect(classifyGuardedAdmission(facts({ capability: { ...CAPABILITY, productionEligible: true } as unknown as GuardCapability })).green).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          foreign: {
            ...facts().foreign,
            read: read({ sessionID: FOREIGN, status: "ok" }),
          },
        }),
      ).green,
    ).toBe(false)
  })

  test("every response is bound to its actual session and exact capability", () => {
    const wrongSession = [
      facts({ initialRead: read({ sessionID: FOREIGN }) }),
      facts({ pendingOne: { ...facts().pendingOne, read: read({ sessionID: FOREIGN }) } }),
      facts({ admission: { ...facts().admission, result: admit({ sessionID: FOREIGN }) } }),
      facts({ delivery: { ...facts().delivery, read: read({ sessionID: FOREIGN }) } }),
      facts({ foreign: { ...facts().foreign, read: read({ sessionID: SESSION }) } }),
      facts({ foreign: { ...facts().foreign, admit: admit({ sessionID: SESSION }) } }),
      facts({ form: { ...facts().form, read: read({ sessionID: SESSION }) } }),
      facts({ form: { ...facts().form, admission: admit({ sessionID: SESSION, inboxID: "msg_form_w9" }) } }),
      facts({ form: { ...facts().form, sessionID: FOREIGN } }),
    ]
    for (const variant of wrongSession) {
      expect(classifyGuardedAdmission(variant).green).toBe(false)
    }

    const wrongCapability = { ...CAPABILITY, productionEligible: true } as unknown as GuardCapability
    for (const variant of [
      facts({ createdCapability: wrongCapability }),
      facts({ initialRead: read({ capability: wrongCapability }) }),
      facts({ pendingOne: { ...facts().pendingOne, admit: admit({ capability: wrongCapability }) } }),
      facts({ admission: { ...facts().admission, read: read({ capability: wrongCapability }) } }),
      facts({ pendingTwo: { ...facts().pendingTwo, promote: promote({ capability: wrongCapability }) } }),
      facts({ delivery: { ...facts().delivery, result: promote({ capability: wrongCapability }) } }),
      facts({ form: { ...facts().form, createdCapability: wrongCapability } }),
      facts({ form: { ...facts().form, admission: admit({ sessionID: FORM, capability: wrongCapability }) } }),
    ]) {
      expect(classifyGuardedAdmission(variant).green).toBe(false)
    }
  })

  test("named response fields are paired by session ID, not by object identity", () => {
    const formRead = read({ sessionID: FORM })
    const shared = facts({
      initialRead: formRead,
      form: { ...facts().form, read: formRead },
    })
    expect(classifyGuardedAdmission(shared).green).toBe(false)

    const wrongFormRead = facts({
      form: { ...facts().form, read: read({ sessionID: SESSION }) },
    })
    const result = classifyGuardedAdmission(wrongFormRead)
    expect(result.green).toBe(false)
    expect(result.formWaitCoverage).toBe("not-observed")

    const wrongFormGuard = facts({
      form: { ...facts().form, read: read({ sessionID: FORM, status: "unknown", guard: "missing" }) },
    })
    const guardResult = classifyGuardedAdmission(wrongFormGuard)
    expect(guardResult.green).toBe(false)
    expect(guardResult.formWaitCoverage).toBe("not-observed")
  })

  test("confirmed admission counts only admitted, bound, capability-valid responses", () => {
    expect(confirmedGuardedAdmissions(facts())).toBe(2)
    expect(
      confirmedGuardedAdmissions(
        facts({
          admission: { ...facts().admission, result: null },
          form: { ...facts().form, admission: null },
        }),
      ),
    ).toBe(0)
    expect(
      confirmedGuardedAdmissions(
        facts({
          form: {
            ...facts().form,
            admission: admit({ sessionID: FORM, status: "unknown", reason: "unknown" }),
          },
        }),
      ),
    ).toBe(1)
    expect(
      confirmedGuardedAdmissions(
        facts({
          admission: {
            ...facts().admission,
            result: admit({ status: "blocked", reason: "permission-pending" }),
          },
        }),
      ),
    ).toBe(1)
    expect(
      confirmedGuardedAdmissions(
        facts({
          form: {
            ...facts().form,
            admission: admit({ sessionID: SESSION, inboxID: "msg_form_w9" }),
          },
        }),
      ),
    ).toBe(1)
    expect(
      confirmedGuardedAdmissions(
        facts({
          admission: {
            ...facts().admission,
            result: admit({
              capability: { ...CAPABILITY, productionEligible: true } as unknown as GuardCapability,
            }),
          },
        }),
      ),
    ).toBe(1)
  })

  test("the form wait is only observed-uncovered when real guarded admission is admitted but the form remains pending", () => {
    expect(
      classifyGuardedAdmission(
        facts({
          form: {
            ...facts().form,
            admission: admit({ sessionID: FORM, status: "blocked", reason: "permission-pending" }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({ form: { ...facts().form, stillPending: false } }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({ form: { ...facts().form, publicInbox: 0 } }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({ form: { ...facts().form, admission: null } }),
      ).green,
    ).toBe(false)
  })

  test("a pending permission must block admission and promote with no marker loss", () => {
    expect(
      classifyGuardedAdmission(
        facts({
          pendingOne: {
            ...facts().pendingOne,
            admit: admit({ status: "admitted" }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          pendingTwo: {
            ...facts().pendingTwo,
            promote: promote({ status: "delivered", promoted: 1 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          pendingTwo: {
            ...facts().pendingTwo,
            read: read({ permission: "pending", inboxPending: 0, markers: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
  })

  test("promote must be exactly delivered/promoted=1 and the message must be stored once", () => {
    expect(
      classifyGuardedAdmission(
        facts({
          delivery: {
            ...facts().delivery,
            result: promote({ promoted: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          delivery: {
            ...facts().delivery,
            db: db({ messageIDCount: 0 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          delivery: {
            ...facts().delivery,
            db: db({ textCount: 2 }),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          delivery: {
            ...facts().delivery,
            read: read({ inboxPending: 1, markers: 1 }),
          },
        }),
      ).green,
    ).toBe(false)
  })

  test("a form wait must be observed as an uncovered limitation", () => {
    const notObserved = facts({
      form: {
        sessionID: null,
        createdCapability: null,
        pending: false,
        listed: false,
        admission: null,
        publicInbox: null,
        stillPending: false,
        read: null,
      },
    })
    const result = classifyGuardedAdmission(notObserved)
    expect(result.green).toBe(false)
    expect(result.formWaitCoverage).toBe("not-observed")

    const formReadSaysPending = classifyGuardedAdmission(
      facts({
        form: {
          ...facts().form,
          read: read({ sessionID: FORM, permission: "pending" }),
        },
      }),
    )
    expect(formReadSaysPending.green).toBe(false)
  })

  test("the .3 negative must be started, seam-free and unsupported", () => {
    expect(
      classifyGuardedAdmission(
        facts({
          previous: {
            ...facts().previous,
            failure: "previous-start-error",
            started: false,
          },
        }),
      ).verdict,
    ).toBe("blocked")
    expect(
      classifyGuardedAdmission(
        facts({
          previous: {
            ...facts().previous,
            started: false,
          },
        }),
      ).verdict,
    ).toBe("blocked")
    expect(
      classifyGuardedAdmission(
        facts({
          previous: {
            ...facts().previous,
            hello: hello(true),
          },
        }),
      ).green,
    ).toBe(false)
    expect(
      classifyGuardedAdmission(
        facts({
          previous: {
            ...facts().previous,
            create: { ok: false, blocked: "host-error", capability: null },
          },
        }),
      ).green,
    ).toBe(false)
  })

  test("cleanup failure or an explicit failure is red even when the data path passed", () => {
    for (const cleanup of [
      { ...facts().cleanup, candidateStopped: false },
      { ...facts().cleanup, candidatePortClosed: false },
      { ...facts().cleanup, previousStopped: false },
      { ...facts().cleanup, previousPortClosed: false },
      { ...facts().cleanup, liveUntouched: false },
      { ...facts().cleanup, artifactsUnchanged: false },
    ]) {
      const result = classifyGuardedAdmission(facts({ cleanup }))
      expect(result.verdict).toBe("failed")
      expect(result.green).toBe(false)
      expect(result.productionEligible).toBe(false)
      expect(result.claimsWholeHostClear).toBe(false)
    }
    expect(classifyGuardedAdmission(facts({ failure: "scenario-error" })).verdict).toBe("failed")
  })
})
