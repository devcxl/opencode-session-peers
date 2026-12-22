import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { openJournalSentinel } from "../scripts/research/watchdog/64/sentinel.ts"

test("the read-only journal sentinel initializes its SQLite pragmas without changing the database", () => {
  const root = mkdtempSync(join(tmpdir(), "watch64-sentinel-"))
  const path = join(root, "probe.sqlite3")
  try {
    const fixture = new Database(path)
    fixture.run("CREATE TABLE fixture (id INTEGER PRIMARY KEY)")
    fixture.close()
    const before = readFileSync(path)
    const sentinel = openJournalSentinel(path)
    try {
      expect(sentinel.tableNames()).toEqual([])
    } finally {
      sentinel.close()
    }
    expect(readFileSync(path)).toEqual(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
