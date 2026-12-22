/**
 * Offline W10 DB-facts tests. Form message facts must be bound to the form
 * session; permission facts to the research session; all in one snapshot.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GuardedDbError } from "../scripts/research/watchdog/64/guarded-admission-db.ts"
import { inspectFormGuardDb } from "../scripts/research/watchdog/64/form-guard-db.ts"

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function database(): { readonly path: string; readonly db: Database } {
  const root = mkdtempSync(join(tmpdir(), "watchdog-64-w10-db-"))
  scratch.push(root)
  const path = join(root, "w10.sqlite3")
  const db = new Database(path)
  db.run("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT)")
  db.run("CREATE TABLE session_inbox (id TEXT, session_id TEXT)")
  db.run("CREATE TABLE session_inbox_guard (inbox_id TEXT, session_id TEXT)")
  db.run("CREATE TABLE session_inbox_guard_requirement (inbox_id TEXT, session_id TEXT)")
  db.run("CREATE TABLE session_wait_guard (session_id TEXT, version INTEGER, coverage TEXT, permission_open_count INTEGER)")
  db.run("CREATE TABLE session_permission_journal (session_id TEXT, op TEXT, wait_key TEXT)")
  db.run("CREATE TABLE session_form_journal (session_id TEXT, op TEXT, wait_key TEXT)")
  return { path, db }
}

const input = {
  researchSessionID: "ses_research",
  foreignSessionID: "ses_foreign",
  formSessionID: "ses_form",
  inboxID: "msg_w10",
  text: "probe",
  globalSessionID: "global",
} as const

describe("the W10 DB facts helper", () => {
  test("binds form message/marker/provenance to the form session and guards by session", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_message VALUES ('msg_w10', 'ses_form', '{\"text\":\"probe\"}')")
      db.run("INSERT INTO session_message VALUES ('msg_decoy', 'ses_research', '{\"text\":\"probe\"}')")
      db.run("INSERT INTO session_inbox VALUES ('msg_w10', 'ses_form')")
      db.run("INSERT INTO session_inbox_guard VALUES ('msg_w10', 'ses_form')")
      db.run("INSERT INTO session_inbox_guard_requirement VALUES ('msg_w10', 'ses_form')")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_research', 2, 'participating-permission+form', 0)")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_form', 2, 'participating-permission+form', 0)")
      db.run("INSERT INTO session_permission_journal VALUES ('ses_research', 'open', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')")
      db.run("INSERT INTO session_permission_journal VALUES ('ses_research', 'close', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')")
      db.run("INSERT INTO session_form_journal VALUES ('ses_form', 'open', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')")
      db.run("INSERT INTO session_form_journal VALUES ('global', 'open', 'cccccccccccccccccccccccccccccccc')")
    } finally {
      db.close()
    }
    const facts = inspectFormGuardDb(path, input)
    expect(facts).toMatchObject({
      snapshot: "single-read-only-transaction",
      messageIDCount: 1,
      textCount: 1,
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
      globalFormOpenRows: 1,
    })
  })

  test("a message/inbox/marker on the research session is not counted for the form session", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_message VALUES ('msg_w10', 'ses_research', '{\"text\":\"probe\"}')")
      db.run("INSERT INTO session_inbox VALUES ('msg_w10', 'ses_research')")
      db.run("INSERT INTO session_inbox_guard VALUES ('msg_w10', 'ses_research')")
      db.run("INSERT INTO session_inbox_guard_requirement VALUES ('msg_w10', 'ses_research')")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_research', 2, 'participating-permission+form', 0)")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_form', 2, 'participating-permission+form', 0)")
    } finally {
      db.close()
    }
    const facts = inspectFormGuardDb(path, input)
    expect(facts).toMatchObject({
      messageIDCount: 0,
      textCount: 0,
      inboxRows: 0,
      markerRows: 0,
      requirementRows: 0,
      formGuardRow: true,
      researchGuardRow: true,
      foreignGuardRow: false,
    })
  })

  test("a malformed guard row is an error, not zero", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_wait_guard VALUES ('ses_research', 2, 'participating-permission+form', 'bad')")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_form', 2, 'participating-permission+form', 0)")
    } finally {
      db.close()
    }
    expect(() => inspectFormGuardDb(path, input)).toThrow(GuardedDbError)
    try {
      inspectFormGuardDb(path, input)
    } catch (error) {
      expect((error as GuardedDbError).code).toBe("db-guard-invalid")
    }
  })

  test("an unavailable DB is a fixed error", () => {
    expect(() =>
      inspectFormGuardDb("/tmp/opencode/does-not-exist-w10.sqlite3", input),
    ).toThrow(GuardedDbError)
    try {
      inspectFormGuardDb("/tmp/opencode/does-not-exist-w10.sqlite3", input)
    } catch (error) {
      expect((error as GuardedDbError).code).toBe("db-unavailable")
    }
  })
})
