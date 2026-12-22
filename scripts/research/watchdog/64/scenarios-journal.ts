/**
 * The opt-in `journal` scenario.
 *
 * It admits one real user input with `resume:false`, changes delivery from
 * steer to queue (no wake) and cancels it. This produces enqueue, delivery and
 * cancel journal rows without a business turn. Actual `deliver`, forms, retry
 * and permissions remain not covered.
 */

import { randomUUID } from "node:crypto"

import {
  containsSentinel,
  eventOrderIssue,
  journalRowIssue,
  metadataColumnsIssue,
} from "./probe-plugin/protocol.ts"
import {
  checkSnapshotContract,
  closeObservation,
  idleExecution,
  journalEvents,
  ObservationReader,
  requireAvailable,
  startObservation,
  type ScenarioContext,
} from "./scenario-support.ts"

export interface JournalFacts {
  readonly sentinel: string
}

export async function runJournalScenarios(ctx: ScenarioContext): Promise<JournalFacts> {
  const created = await ctx.api.createSession({
    directory: ctx.projectA,
    title: "watchdog-64 observation journal",
  })
  ctx.sessions.journal = created.id

  const observation = await startObservation(ctx, ctx.projectA, created.id, "iterate")
  const snapshot = requireAvailable(ctx, "journal", observation.snapshot)
  checkSnapshotContract(ctx, "journal", snapshot)
  ctx.checks.equal("journal.baseline.ordinal", snapshot.inbox.ordinal, 1)
  const reader = new ObservationReader(ctx, ctx.projectA, observation.observationID)

  const sentinelText = `WATCH64_JOURNAL_SENTINEL_${randomUUID().replaceAll("-", "")}`
  const admitted = await ctx.api.prompt({
    sessionID: created.id,
    text: sentinelText,
    delivery: "steer",
    resume: false,
  })
  ctx.checks.add("journal.admitted.id", admitted.id.length > 0)
  ctx.checks.equal("journal.admitted.type", admitted.type, "user")
  ctx.checks.equal("journal.admitted.delivery", admitted.delivery, "steer")
  ctx.checks.equal("journal.admitted.sentinelLeak", containsSentinel(admitted, sentinelText), false)

  const enqueue = await reader.waitFor((event) => event.journal?.op === "enqueue", "enqueue journal row")
  ctx.checks.equal("journal.enqueue.inboxID", enqueue.journal?.inboxID, admitted.id)
  ctx.checks.equal("journal.enqueue.inboxType", enqueue.journal?.inboxType, "user")
  ctx.checks.equal("journal.enqueue.delivery", enqueue.journal?.delivery, "steer")
  ctx.checks.add("journal.enqueue.cursorSeq", enqueue.cursor.kind === "durable" && enqueue.cursor.seq >= snapshot.inbox.cursor)

  await ctx.api.patchInbox(created.id, admitted.id, "queue")
  const delivery = await reader.waitFor((event) => event.journal?.op === "delivery", "delivery journal row")
  ctx.checks.equal("journal.delivery.inboxID", delivery.journal?.inboxID, admitted.id)
  ctx.checks.equal("journal.delivery.delivery", delivery.journal?.delivery, "queue")
  ctx.checks.equal("journal.delivery.inboxType", delivery.journal?.inboxType, null)

  await ctx.api.cancelInbox(created.id, admitted.id)
  const cancel = await reader.waitFor((event) => event.journal?.op === "cancel", "cancel journal row")
  ctx.checks.equal("journal.cancel.inboxID", cancel.journal?.inboxID, admitted.id)
  ctx.checks.equal("journal.cancel.delivery", cancel.journal?.delivery, null)
  ctx.checks.equal("journal.cancel.inboxType", cancel.journal?.inboxType, null)

  await reader.settle(300)
  const observedJournal = journalEvents(reader.events)
  ctx.checks.equal(
    "journal.ops",
    observedJournal.map((event) => event.journal?.op),
    ["enqueue", "delivery", "cancel"],
  )
  ctx.checks.equal("journal.order", eventOrderIssue(reader.events), null)
  ctx.checks.equal("journal.sentinelInEvents", containsSentinel(reader.events, sentinelText), false)

  const inbox = await ctx.api.inbox(created.id)
  ctx.checks.equal("journal.inboxAfterCancel", inbox, [])
  ctx.checks.equal("journal.inboxRows", ctx.sentinel.inboxCount(created.id), 0)
  const rows = ctx.sentinel.rows(created.id)
  ctx.checks.equal("journal.rowCount", rows.length, 3)
  ctx.checks.equal("journal.integrity", ctx.sentinel.integrity(created.id), null)
  ctx.checks.equal("journal.rowColumns", metadataColumnsIssue(ctx.sentinel.journalColumns()), null)
  for (const [index, row] of rows.entries()) {
    const event = observedJournal[index]
    ctx.checks.equal(`journal.row[${index}].matches`, event === undefined ? "missing event" : journalRowIssue(row, event), null)
  }
  ctx.checks.equal("journal.sentinelInRows", containsSentinel(rows, sentinelText), false)
  const head = ctx.sentinel.head(created.id)
  ctx.checks.equal("journal.head", head, {
    ordinal: 3,
    seq: rows[rows.length - 1]?.seq ?? -1,
    version: 1,
  })

  const after = await startObservation(ctx, ctx.projectA, created.id, "none")
  const afterSnapshot = requireAvailable(ctx, "journal.after", after.snapshot)
  ctx.checks.equal("journal.after.items", afterSnapshot.inbox.items, [])
  ctx.checks.equal("journal.after.execution", afterSnapshot.execution, idleExecution)
  ctx.checks.equal("journal.after.ordinal", afterSnapshot.inbox.ordinal, snapshot.inbox.ordinal + 3)
  ctx.checks.add("journal.after.cursor", afterSnapshot.inbox.cursor > snapshot.inbox.cursor)
  const afterClosed = await closeObservation(ctx, ctx.projectA, after.observationID)
  ctx.checks.equal("journal.after.close", afterClosed.closed, true)

  const closed = await closeObservation(ctx, ctx.projectA, observation.observationID)
  ctx.checks.equal("journal.close", closed.closed, true)
  ctx.checks.equal("journal.eventsNoPayload", containsSentinel(reader.events, sentinelText), false)

  return { sentinel: sentinelText }
}
