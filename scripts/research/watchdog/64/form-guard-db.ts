/**
 * Read-only W10 DB facts. All counts and guard rows are read inside one
 * read-only SQLite transaction. The form admission/message facts are bound to
 * the form session; permission facts are bound to the research session.
 */

import { Database } from "bun:sqlite"

import { GuardedDbError, parseSafeCount } from "./guarded-admission-db.ts"

export interface FormGuardDbFacts {
  readonly snapshot: "single-read-only-transaction"
  readonly messageIDCount: number
  readonly textCount: number
  readonly inboxRows: number
  readonly markerRows: number
  readonly requirementRows: number
  readonly formGuardRow: boolean
  readonly formGuardVersion: number | null
  readonly formGuardCoverage: string | null
  readonly formGuardPermissionOpenCount: number | null
  readonly researchGuardRow: boolean
  readonly researchGuardVersion: number | null
  readonly researchGuardCoverage: string | null
  readonly researchGuardPermissionOpenCount: number | null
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
      // Best effort; a failed inspection must be red at the caller.
    }
  }
}

interface GuardFacts {
  readonly row: boolean
  readonly version: number | null
  readonly coverage: string | null
  readonly permissionOpenCount: number | null
}

function readGuard(database: Database, sessionID: string): GuardFacts {
  const row = database
    .query("SELECT version, coverage, permission_open_count FROM session_wait_guard WHERE session_id = ?")
    .get(sessionID) as { version?: unknown; coverage?: unknown; permission_open_count?: unknown } | null | undefined
  if (row === undefined || row === null) {
    return { row: false, version: null, coverage: null, permissionOpenCount: null }
  }
  const version = parseSafeCount(row.version)
  const permissionOpenCount = parseSafeCount(row.permission_open_count)
  if (version === null || permissionOpenCount === null || typeof row.coverage !== "string") {
    throw new GuardedDbError("db-guard-invalid")
  }
  return {
    row: true,
    version,
    coverage: row.coverage,
    permissionOpenCount,
  }
}

function readFacts(database: Database, input: FormGuardDbInput): FormGuardDbFacts {
  const count = (sql: string, ...params: string[]): number => {
    const row = database.query(sql).get(...params) as { n?: unknown } | undefined
    const value = parseSafeCount(row?.n)
    if (value === null) throw new GuardedDbError("db-count-invalid")
    return value
  }
  const formGuard = readGuard(database, input.formSessionID)
  const researchGuard = readGuard(database, input.researchSessionID)
  const foreignGuard = readGuard(database, input.foreignSessionID)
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
      input.formSessionID,
    ),
    textCount: count(
      "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND instr(data, ?) > 0",
      input.formSessionID,
      input.text,
    ),
    inboxRows: count(
      "SELECT COUNT(*) AS n FROM session_inbox WHERE id = ? AND session_id = ?",
      input.inboxID,
      input.formSessionID,
    ),
    markerRows: count(
      "SELECT COUNT(*) AS n FROM session_inbox_guard WHERE inbox_id = ? AND session_id = ?",
      input.inboxID,
      input.formSessionID,
    ),
    requirementRows: count(
      "SELECT COUNT(*) AS n FROM session_inbox_guard_requirement WHERE inbox_id = ? AND session_id = ?",
      input.inboxID,
      input.formSessionID,
    ),
    formGuardRow: formGuard.row,
    formGuardVersion: formGuard.version,
    formGuardCoverage: formGuard.coverage,
    formGuardPermissionOpenCount: formGuard.permissionOpenCount,
    researchGuardRow: researchGuard.row,
    researchGuardVersion: researchGuard.version,
    researchGuardCoverage: researchGuard.coverage,
    researchGuardPermissionOpenCount: researchGuard.permissionOpenCount,
    foreignGuardRow: foreignGuard.row,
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
