/**
 * Read-only W9 DB facts for the real scratch database.
 *
 * All counts and the guard row are read inside one explicit read-only SQLite
 * transaction. A missing/unknown count is an error, never zero; callers must
 * turn the whole run red.
 */

import { Database } from "bun:sqlite"

import type { GuardedDbFacts } from "./guarded-admission-verdict.ts"

export type GuardedDbErrorCode = "db-unavailable" | "db-count-invalid" | "db-guard-invalid"

export class GuardedDbError extends Error {
  constructor(readonly code: GuardedDbErrorCode) {
    super(code)
    this.name = "GuardedDbError"
  }
}

/** Strict parser used for every COUNT/guard value. */
export function parseSafeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export interface GuardedDbInput {
  readonly researchSessionID: string
  readonly foreignSessionID: string
  readonly inboxID: string
  readonly text: string
}

export function inspectGuardedDb(databasePath: string, input: GuardedDbInput): GuardedDbFacts {
  let database: Database | undefined
  try {
    database = new Database(databasePath, { readonly: true })
    database.run("PRAGMA busy_timeout = 1000")
    database.run("BEGIN")
    const facts = readFacts(database, input)
    database.run("COMMIT")
    return facts
  } catch (error) {
    try {
      database?.run("ROLLBACK")
    } catch {
      // The transaction may not have started.
    }
    if (error instanceof GuardedDbError) throw error
    throw new GuardedDbError("db-unavailable")
  } finally {
    try {
      database?.close()
    } catch {
      // The caller turns a failed inspection red; close is best effort.
    }
  }
}

function readFacts(database: Database, input: GuardedDbInput): GuardedDbFacts {
  const count = (sql: string, ...params: string[]): number => {
    const row = database.query(sql).get(...params) as { n?: unknown } | undefined
    const value = parseSafeCount(row?.n)
    if (value === null) throw new GuardedDbError("db-count-invalid")
    return value
  }

  const guard = database
    .query("SELECT permission_open_count FROM session_wait_guard WHERE session_id = ?")
    .get(input.researchSessionID) as { permission_open_count?: unknown } | undefined
  let guardRow = false
  let guardPermissionOpenCount: number | null = null
  if (guard !== undefined) {
    guardRow = true
    const parsed = parseSafeCount(guard.permission_open_count)
    if (parsed === null) throw new GuardedDbError("db-guard-invalid")
    guardPermissionOpenCount = parsed
  }

  return {
    snapshot: "single-read-only-transaction",
    messageIDCount: count(
      "SELECT COUNT(*) AS n FROM session_message WHERE id = ? AND session_id = ?",
      input.inboxID,
      input.researchSessionID,
    ),
    textCount: count(
      "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND instr(data, ?) > 0",
      input.researchSessionID,
      input.text,
    ),
    inboxRows: count("SELECT COUNT(*) AS n FROM session_inbox WHERE id = ?", input.inboxID),
    markerRows: count("SELECT COUNT(*) AS n FROM session_inbox_guard WHERE inbox_id = ?", input.inboxID),
    guardRow,
    guardPermissionOpenCount,
    foreignGuardRow:
      count("SELECT COUNT(*) AS n FROM session_wait_guard WHERE session_id = ?", input.foreignSessionID) > 0,
    permissionOpenRows: count(
      `SELECT COUNT(*) AS n FROM session_permission_journal AS o
       WHERE o.session_id = ? AND o.op = 'open'
         AND NOT EXISTS (
           SELECT 1 FROM session_permission_journal AS c
           WHERE c.session_id = o.session_id AND c.wait_key = o.wait_key AND c.op = 'close'
         )`,
      input.researchSessionID,
    ),
  }
}
