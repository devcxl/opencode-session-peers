/**
 * Offline W9 DB-fact tests. The safe parser and a read-only snapshot are
 * checked without starting a host.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  GuardedDbError,
  inspectGuardedDb,
  parseSafeCount,
} from "../scripts/research/watchdog-64/guarded-admission-db.ts"

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function database(): { readonly path: string; readonly db: Database } {
  const root = mkdtempSync(join(tmpdir(), "watchdog-64-w9-db-"))
  scratch.push(root)
  const path = join(root, "w9.sqlite3")
  const db = new Database(path)
  db.run("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT)")
  db.run("CREATE TABLE session_inbox (id TEXT)")
  db.run("CREATE TABLE session_inbox_guard (inbox_id TEXT)")
  db.run("CREATE TABLE session_wait_guard (session_id TEXT, permission_open_count INTEGER)")
  db.run("CREATE TABLE session_permission_journal (session_id TEXT, op TEXT, wait_key TEXT)")
  return { path, db }
}

describe("the W9 DB facts helper", () => {
  test("accepts only non-negative safe integer counts", () => {
    expect(parseSafeCount(0)).toBe(0)
    expect(parseSafeCount(3)).toBe(3)
    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0", null, undefined, {}]) {
      expect(parseSafeCount(value)).toBeNull()
    }
  })

  test("reads all facts in one read-only snapshot and reports the snapshot marker", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_message VALUES ('msg_w9', 'ses_w9', '{\"text\":\"probe\"}')")
      db.run("INSERT INTO session_inbox VALUES ('msg_w9')")
      db.run("INSERT INTO session_inbox_guard VALUES ('msg_w9')")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_w9', 0)")
      db.run("INSERT INTO session_wait_guard VALUES ('ses_foreign', 0)")
      db.run("INSERT INTO session_permission_journal VALUES ('ses_w9', 'open', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')")
      db.run("INSERT INTO session_permission_journal VALUES ('ses_w9', 'close', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')")
    } finally {
      db.close()
    }
    const facts = inspectGuardedDb(path, {
      researchSessionID: "ses_w9",
      foreignSessionID: "ses_foreign",
      inboxID: "msg_w9",
      text: "probe",
    })
    expect(facts).toMatchObject({
      snapshot: "single-read-only-transaction",
      messageIDCount: 1,
      textCount: 1,
      inboxRows: 1,
      markerRows: 1,
      guardRow: true,
      guardPermissionOpenCount: 0,
      foreignGuardRow: true,
      permissionOpenRows: 0,
    })
  })

  test("a malformed guard count is an error, never a silent zero", () => {
    const { path, db } = database()
    try {
      db.run("INSERT INTO session_wait_guard VALUES ('ses_w9', 'bad')")
    } finally {
      db.close()
    }
    expect(() =>
      inspectGuardedDb(path, {
        researchSessionID: "ses_w9",
        foreignSessionID: "ses_foreign",
        inboxID: "msg_w9",
        text: "probe",
      }),
    ).toThrow(GuardedDbError)
    try {
      inspectGuardedDb(path, {
        researchSessionID: "ses_w9",
        foreignSessionID: "ses_foreign",
        inboxID: "msg_w9",
        text: "probe",
      })
    } catch (error) {
      expect(error).toBeInstanceOf(GuardedDbError)
      expect((error as GuardedDbError).code).toBe("db-guard-invalid")
    }
  })

  test("an unavailable database is a fixed error, not zero facts", () => {
    expect(() =>
      inspectGuardedDb("/tmp/opencode/does-not-exist-w9.sqlite3", {
        researchSessionID: "ses_w9",
        foreignSessionID: "ses_foreign",
        inboxID: "msg_w9",
        text: "probe",
      }),
    ).toThrow(GuardedDbError)
    try {
      inspectGuardedDb("/tmp/opencode/does-not-exist-w9.sqlite3", {
        researchSessionID: "ses_w9",
        foreignSessionID: "ses_foreign",
        inboxID: "msg_w9",
        text: "probe",
      })
    } catch (error) {
      expect((error as GuardedDbError).code).toBe("db-unavailable")
    }
  })
})
