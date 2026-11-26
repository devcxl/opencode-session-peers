/**
 * Offline W10 DB-facts tests for the future .5 schema. No host is started.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GuardedDbError } from "../scripts/research/watchdog-64/guarded-admission-db.ts"
import { inspectFormGuardDb } from "../scripts/research/watchdog-64/form-guard-db.ts"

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
  db.run("CREATE TABLE session_inbox (id TEXT)")
  db.run("CREATE TABLE session_inbox_guard (inbox_id TEXT)")
  db.run("CREATE TABLE session_inbox_guard_requirement (inbox_id TEXT)")
  db.run("CREATE TABLE session_wait_guard (session_id TEXT, permission_open_count INTEGER)")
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
  test("reads message, marker, provenance and form facts in one snapshot", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_message VALUES ('msg_w10', 'ses_research', '{\"text\":\"probe\"}')")
      db.run("INSERT INTO session_inbox VALUES ('msg_w10')")
      db.run("INSERT INTO session_inbox_guard VALUES ('msg_w10')")
      db.run("INSERT INTO session_inbox_guard_requirement VALUES ('msg_w10')")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_research', 0)")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_foreign', 0)")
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
      guardRow: true,
      guardPermissionOpenCount: 0,
      foreignGuardRow: true,
      permissionOpenRows: 0,
      formOpenRows: 1,
      globalFormOpenRows: 1,
    })
  })

  test("a malformed guard count is an error, not zero", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_wait_guard VALUES ('ses_research', 'bad')")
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
