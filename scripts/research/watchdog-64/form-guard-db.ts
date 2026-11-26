/**
 * Read-only W10 DB facts scaffold. It reuses the W9 strict count parser and
 * one explicit read-only SQLite transaction. Missing/unknown counts are errors,
 * never zero.
 */

import { Database } from "bun:sqlite"

import { GuardedDbError, parseSafeCount } from "./guarded-admission-db.ts"

export interface FormGuardDbFacts {
  readonly snapshot: "single-read-only-transaction"
  readonly messageIDCount: number
  readonly textCount: number
  readonly inboxRows: number
  readonly markerRows: number
  /** Durable provenance row for the guarded admission. */
  readonly requirementRows: number
  readonly guardRow: boolean
  readonly guardPermissionOpenCount: number | null
  readonly foreignGuardRow: boolean
  readonly permissionOpenRows: number
  readonly formOpenRows: number
  readonly globalFormOpenRows: number
}

export interface FormGuardDbInput {
  readonly researchSessionID: string
  readonly foreignSessionID: string
  readonly formSessionID: string
  readonly inboxID: string
  readonly text: string
  readonly globalSessionID?: string
}

export function inspectFormGuardDb(databasePath: string, input: FormGuardDbInput): FormGuardDbFacts {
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
      // Best effort; the caller turns a failed inspection red.
    }
  }
}

function readFacts(database: Database, input: FormGuardDbInput): FormGuardDbFacts {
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
  const formOpen = (sessionID: string): number =>
    count(
      `SELECT COUNT(*) AS n FROM session_form_journal AS o
       WHERE o.session_id = ? AND o.op = 'open'
         AND NOT EXISTS (
           SELECT 1 FROM session_form_journal AS c
           WHERE c.session_id = o.session_id AND c.wait_key = o.wait_key AND c.op = 'close'
         )`,
      sessionID,
    )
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
    requirementRows: count(
      "SELECT COUNT(*) AS n FROM session_inbox_guard_requirement WHERE inbox_id = ?",
      input.inboxID,
    ),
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
    formOpenRows: formOpen(input.formSessionID),
    globalFormOpenRows: formOpen(input.globalSessionID ?? "global"),
  }
}
