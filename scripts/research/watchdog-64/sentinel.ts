/**
 * Harness-only read-only inspection of the probe instance's own database.
 *
 * The production plugin is not allowed to read the host DB, and the probe
 * plugin does not. The external harness may open the throwaway database to
 * verify the journal table/head facts the observation contract depends on:
 * metadata-only columns, monotonic ordinals, exact head, and that deleting a
 * Session did not cascade its journal history away.
 *
 * The connection is opened read-only with `query_only`; every write is a bug.
 */

import { Database } from "bun:sqlite"

import {
  type JournalHeadView,
  type JournalRowView,
  journalIntegrityIssue,
  metadataColumnsIssue,
  type Issue,
} from "./probe-plugin/protocol.ts"

const JOURNAL = "session_observation_journal"
const HEAD = "session_observation_journal_head"

interface ColumnRow {
  readonly name: string
}

interface JournalSqlRow {
  readonly ordinal: number
  readonly seq: number
  readonly event_id: string
  readonly op: string
  readonly inbox_id: string | null
  readonly inbox_type: string | null
  readonly delivery: string | null
}

interface HeadSqlRow {
  readonly ordinal: number
  readonly seq: number
  readonly version: number
}

interface SequenceRow {
  readonly seq: number
}

interface CountRow {
  readonly count: number
}

export interface JournalSentinel {
  tableNames(): readonly string[]
  journalColumns(): readonly string[]
  headColumns(): readonly string[]
  rows(sessionID: string): readonly JournalRowView[]
  head(sessionID: string): JournalHeadView | null
  eventSequence(sessionID: string): number | undefined
  inboxCount(sessionID: string): number
  sessionExists(sessionID: string): boolean
  journalRowCount(sessionID: string): number
  integrity(sessionID: string): Issue | null
  close(): void
}

export function openJournalSentinel(path: string): JournalSentinel {
  const db = new Database(path, { readonly: true, strict: true })
  db.run("PRAGMA busy_timeout = 2_000")
  db.run("PRAGMA query_only = ON")

  const columns = (table: string): readonly string[] =>
    db
      .query<ColumnRow, []>(`PRAGMA table_info("${table}")`)
      .all()
      .map((row) => row.name)

  const rows = (sessionID: string): readonly JournalRowView[] =>
    db
      .query<JournalSqlRow, [string]>(
        `SELECT ordinal, seq, event_id, op, inbox_id, inbox_type, delivery
           FROM ${JOURNAL}
          WHERE session_id = ?
          ORDER BY ordinal`,
      )
      .all(sessionID)
      .map((row) => ({
        ordinal: row.ordinal,
        seq: row.seq,
        event_id: row.event_id,
        op: row.op,
        inbox_id: row.inbox_id,
        inbox_type: row.inbox_type,
        delivery: row.delivery,
      }))

  const head = (sessionID: string): JournalHeadView | null => {
    const row = db
      .query<HeadSqlRow, [string]>(
        `SELECT ordinal, seq, version FROM ${HEAD} WHERE session_id = ?`,
      )
      .get(sessionID)
    return row === null ? null : { ordinal: row.ordinal, seq: row.seq, version: row.version }
  }

  return {
    tableNames() {
      return db
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name LIKE 'session_observation_journal%'
            ORDER BY name`,
        )
        .all()
        .map((row) => row.name)
    },

    journalColumns() {
      return columns(JOURNAL)
    },

    headColumns() {
      return columns(HEAD)
    },

    rows,
    head,

    eventSequence(sessionID) {
      const row = db
        .query<SequenceRow, [string]>("SELECT seq FROM event_sequence WHERE aggregate_id = ?")
        .get(sessionID)
      return row === null ? undefined : row.seq
    },

    inboxCount(sessionID) {
      const row = db
        .query<CountRow, [string]>("SELECT COUNT(*) AS count FROM session_inbox WHERE session_id = ?")
        .get(sessionID)
      return row?.count ?? 0
    },

    sessionExists(sessionID) {
      return db.query<{ id: string }, [string]>("SELECT id FROM session_v2 WHERE id = ?").get(sessionID) !== null
    },

    journalRowCount(sessionID) {
      const row = db
        .query<CountRow, [string]>(`SELECT COUNT(*) AS count FROM ${JOURNAL} WHERE session_id = ?`)
        .get(sessionID)
      return row?.count ?? 0
    },

    integrity(sessionID) {
      const columnsIssue = metadataColumnsIssue(columns(JOURNAL))
      if (columnsIssue !== null) return columnsIssue
      return journalIntegrityIssue(rows(sessionID), head(sessionID))
    },

    close() {
      db.close()
    },
  }
}
