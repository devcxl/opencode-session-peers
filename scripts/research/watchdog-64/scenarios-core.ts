/**
 * The zero-prompt `core` scenarios.
 *
 * Idle baseline, missing/cross-location fail-closed, the normal move-control
 * path and delete barriers, close/abort/return behaviour and location eviction.
 * The move path delivers an internal `move` control item before any model
 * select/resolve; no user prompt is admitted and no model request is prepared.
 */

import { randomUUID } from "node:crypto"

import { sleep } from "../../harness/instance.ts"
import { WATCH64_ARTIFACT } from "./artifact.ts"
import { waitForProbeLogEntry } from "./probe-log.ts"
import { ProbeRpcError } from "./rpc.ts"
import {
  JOURNAL_HEAD_COLUMNS,
  eventOrderIssue,
  journalRowIssue,
  metadataColumnsIssue,
  projectHello,
} from "./probe-plugin/protocol.ts"
import {
  checkSnapshotContract,
  closeObservation,
  idleExecution,
  ObservationReader,
  requireAvailable,
  requireUnavailable,
  startObservation,
  waitHello,
  type CoreFacts,
  type ScenarioContext,
} from "./scenario-support.ts"

async function runIdleBaseline(ctx: ScenarioContext): Promise<string> {
  const created = await ctx.api.createSession({
    directory: ctx.projectA,
    title: "watchdog-64 observation baseline",
  })
  ctx.checks.equal("baseline.location", created.directory, ctx.projectA)
  ctx.sessions.baseline = created.id

  const fetched = await ctx.api.getSession(created.id)
  ctx.checks.equal("baseline.fetchedLocation", fetched.directory, ctx.projectA)

  const observation = await startObservation(ctx, ctx.projectA, created.id, "none")
  const snapshot = requireAvailable(ctx, "baseline", observation.snapshot)
  checkSnapshotContract(ctx, "baseline", snapshot)
  ctx.checks.equal("baseline.sessionID", snapshot.sessionID, created.id)
  ctx.checks.equal("baseline.location.directory", snapshot.location.directory, ctx.projectA)
  ctx.checks.equal("baseline.execution", snapshot.execution, idleExecution)
  ctx.checks.equal("baseline.forms", snapshot.forms, [])
  ctx.checks.equal("baseline.retry", snapshot.retry, null)
  ctx.checks.equal("baseline.inbox.items", snapshot.inbox.items, [])
  ctx.checks.equal("baseline.inbox.ordinal", snapshot.inbox.ordinal, 1)
  ctx.checks.equal("baseline.cursor.revision", snapshot.cursor.revision, 0)

  const tables = ctx.sentinel.tableNames()
  ctx.checks.equal("db.tables", tables, ["session_observation_journal", "session_observation_journal_head"])
  const columnIssue = metadataColumnsIssue(ctx.sentinel.journalColumns())
  ctx.checks.equal("db.journalColumns", columnIssue, null)
  ctx.checks.equal(
    "db.headColumns",
    [...ctx.sentinel.headColumns()].sort(),
    [...JOURNAL_HEAD_COLUMNS].sort(),
  )
  ctx.checks.equal("db.baseline.rows", ctx.sentinel.rows(created.id), [])
  ctx.checks.equal("db.baseline.head", ctx.sentinel.head(created.id), null)
  ctx.checks.equal("db.baseline.inboxCount", ctx.sentinel.inboxCount(created.id), 0)
  const sequence = ctx.sentinel.eventSequence(created.id)
  ctx.checks.equal("db.baseline.nextSeq", snapshot.inbox.cursor, (sequence ?? -1) + 1)
  ctx.checks.add("db.baseline.sessionExists", ctx.sentinel.sessionExists(created.id))

  const reader = new ObservationReader(ctx, ctx.projectA, observation.observationID)
  const empty = await reader.poll()
  ctx.checks.equal("baseline.events", empty.events, [])
  ctx.checks.equal("baseline.eventCount", empty.count, 0)
  ctx.checks.equal("baseline.done", empty.done, false)

  const closed = await closeObservation(ctx, ctx.projectA, observation.observationID)
  ctx.checks.equal("baseline.close", closed, { closed: true, already: false, error: null })
  const closedAgain = await closeObservation(ctx, ctx.projectA, observation.observationID)
  ctx.checks.equal("baseline.closeAgain", closedAgain, { closed: true, already: true, error: null })

  return created.id
}

async function runMissing(ctx: ScenarioContext): Promise<void> {
  const missing = `ses_watchdog64_missing_${randomUUID().replaceAll("-", "")}`
  const observation = await startObservation(ctx, ctx.projectA, missing, "none")
  requireUnavailable(ctx, "missing", observation.snapshot, "session-missing")
  ctx.checks.add("missing.boot", observation.snapshot.boot.length > 0)
  ctx.checks.add("missing.incarnation", observation.snapshot.incarnation.length > 0)
  ctx.checks.equal("missing.done", (await new ObservationReader(ctx, ctx.projectA, observation.observationID).poll()).done, false)
  const closed = await closeObservation(ctx, ctx.projectA, observation.observationID)
  ctx.checks.equal("missing.close", closed.closed, true)
}

async function runMoveAndDelete(ctx: ScenarioContext): Promise<string> {
  // Normal move-control path: the source placement stays loaded. The host
  // admits a `move` control item, the runner delivers it and publishes
  // `session.moved` before any model select/resolve. There is no user prompt
  // and no model request by construction; the journal's enqueue/deliver/moved
  // rows are control metadata, not a user turn.
  const created = await ctx.api.createSession({
    directory: ctx.projectC,
    title: "watchdog-64 observation barrier source",
  })
  ctx.checks.equal("barrier.createdLocation", created.directory, ctx.projectC)

  const observation = await startObservation(ctx, ctx.projectC, created.id, "iterate")
  const snapshot = requireAvailable(ctx, "move", observation.snapshot)
  ctx.checks.equal("move.before.location", snapshot.location.directory, ctx.projectC)
  const reader = new ObservationReader(ctx, ctx.projectC, observation.observationID)

  await ctx.api.move(created.id, ctx.projectB)
  const movedJournal = await reader.waitFor(
    (event) => event.journal?.op === "moved",
    "moved journal row",
    10_000,
  )
  // The move-control drain still emits the real started/succeeded transition
  // fence. Those two events cover the transition cursor without a user prompt.
  const startedTransition = await reader.waitFor(
    (event) => event.cursor.kind === "transition" && event.type === "session.execution.started",
    "move execution started",
    8_000,
  )
  const succeededTransition = await reader.waitFor(
    (event) => event.cursor.kind === "transition" && event.type === "session.execution.succeeded",
    "move execution succeeded",
    8_000,
  )
  ctx.checks.equal("move.started.boot", startedTransition.boot, snapshot.boot)
  ctx.checks.equal("move.started.incarnation", startedTransition.incarnation, snapshot.incarnation)
  ctx.checks.add(
    "move.started.revision",
    startedTransition.cursor.kind === "transition" &&
      startedTransition.cursor.revision > snapshot.cursor.revision,
    startedTransition.cursor,
  )
  ctx.checks.add(
    "move.succeeded.revision",
    startedTransition.cursor.kind === "transition" &&
      succeededTransition.cursor.kind === "transition" &&
      succeededTransition.cursor.revision > startedTransition.cursor.revision,
    succeededTransition.cursor,
  )
  ctx.checks.equal("move.transition.journal", startedTransition.journal, null)
  ctx.checks.equal("move.transition.endJournal", succeededTransition.journal, null)
  ctx.checks.add("move.controlWakeObserved", succeededTransition.cursor.kind === "transition")

  const controlEnqueue = reader.events.find(
    (event) => event.journal?.op === "enqueue" && event.journal.inboxType === "move",
  )
  const controlDeliver = reader.events.find(
    (event) => event.journal?.op === "deliver" && event.journal.inboxType === "move",
  )
  ctx.checks.equal("move.controlEnqueue", controlEnqueue?.journal?.inboxType, "move")
  ctx.checks.equal("move.controlEnqueue.delivery", controlEnqueue?.journal?.delivery, "steer")
  ctx.checks.equal("move.controlDeliver", controlDeliver?.journal?.inboxType, "move")
  ctx.checks.equal("move.controlDeliver.delivery", controlDeliver?.journal?.delivery, null)
  ctx.checks.add(
    "move.noUserInput",
    !reader.events.some(
      (event) =>
        event.journal?.inboxType === "user" ||
        event.journal?.inboxType === "synthetic" ||
        event.journal?.inboxType === "compaction",
    ),
  )

  const barriers = reader.events.filter((event) => event.journal?.op === "moved")
  ctx.checks.equal("move.barrierCount", barriers.length, 1)
  for (const [index, barrier] of barriers.entries()) {
    ctx.checks.equal(`move.barrier[${index}].cursor`, barrier.cursor, { kind: "barrier", event: "session.moved" })
    ctx.checks.equal(`move.barrier[${index}].op`, barrier.journal?.op, "moved")
    ctx.checks.equal(`move.barrier[${index}].inboxID`, barrier.journal?.inboxID, null)
    ctx.checks.equal(`move.barrier[${index}].inboxType`, barrier.journal?.inboxType, null)
    ctx.checks.equal(`move.barrier[${index}].delivery`, barrier.journal?.delivery, null)
  }
  ctx.checks.equal("move.order", eventOrderIssue(reader.events), null)
  const movedRows = ctx.sentinel.rows(created.id)
  const movedRow = movedRows.find((row) => row.op === "moved")
  ctx.checks.equal("move.rowMatches", movedRow === undefined ? "missing moved row" : journalRowIssue(movedRow, movedJournal), null)
  ctx.checks.add("move.rows", movedRows.length >= 1, movedRows.length)
  ctx.checks.equal("move.lastOp", movedRows[movedRows.length - 1]?.op, "moved")
  ctx.checks.equal("move.integrity", ctx.sentinel.integrity(created.id), null)
  ctx.checks.add("move.sessionExists", ctx.sentinel.sessionExists(created.id))
  const closed = await closeObservation(ctx, ctx.projectC, observation.observationID)
  ctx.checks.equal("move.close", closed.closed, true)

  const cross = await startObservation(ctx, ctx.projectA, created.id, "none")
  requireUnavailable(ctx, "crossLocation", cross.snapshot, "cross-location")
  const crossClosed = await closeObservation(ctx, ctx.projectA, cross.observationID)
  ctx.checks.equal("crossLocation.close", crossClosed.closed, true)

  const atB = await startObservation(ctx, ctx.projectB, created.id, "none")
  const snapshotB = requireAvailable(ctx, "movedAtB", atB.snapshot)
  ctx.checks.equal("movedAtB.location", snapshotB.location.directory, ctx.projectB)
  ctx.checks.equal("movedAtB.execution", snapshotB.execution.state, "idle")
  ctx.checks.equal("movedAtB.claimed", snapshotB.execution.claimed, false)
  ctx.checks.equal("movedAtB.outcome", snapshotB.execution.outcome, "succeeded")
  ctx.checks.equal("movedAtB.items", snapshotB.inbox.items, [])
  ctx.checks.equal("movedAtB.retry", snapshotB.retry, null)
  const atBClosed = await closeObservation(ctx, ctx.projectB, atB.observationID)
  ctx.checks.equal("movedAtB.close", atBClosed.closed, true)

  const deleted = await startObservation(ctx, ctx.projectB, created.id, "iterate")
  requireAvailable(ctx, "delete.before", deleted.snapshot)
  const deleteReader = new ObservationReader(ctx, ctx.projectB, deleted.observationID)
  await ctx.api.remove(created.id)
  const deletedJournal = await deleteReader.waitFor(
    (event) => event.journal?.op === "deleted",
    "deleted journal row",
    10_000,
  )
  const deleteBarriers = deleteReader.events.filter((event) => event.journal?.op === "deleted")
  ctx.checks.equal("delete.barrierCount", deleteBarriers.length, 1)
  for (const [index, barrier] of deleteBarriers.entries()) {
    ctx.checks.equal(`delete.barrier[${index}].cursor`, barrier.cursor, { kind: "barrier", event: "session.deleted" })
    ctx.checks.equal(`delete.barrier[${index}].op`, barrier.journal?.op, "deleted")
  }
  const deleteClosed = await closeObservation(ctx, ctx.projectB, deleted.observationID)
  ctx.checks.equal("delete.close", deleteClosed.closed, true)

  ctx.checks.equal("delete.sessionRemoved", ctx.sentinel.sessionExists(created.id), false)
  const survivingRows = ctx.sentinel.rows(created.id)
  const deletedRow = survivingRows.find((row) => row.op === "deleted")
  ctx.checks.equal("delete.rowMatches", deletedRow === undefined ? "missing deleted row" : journalRowIssue(deletedRow, deletedJournal), null)
  ctx.checks.add("delete.rowsSurvive", survivingRows.length >= 2, survivingRows.length)
  ctx.checks.add("delete.rowsHaveMoved", survivingRows.some((row) => row.op === "moved"))
  ctx.checks.add("delete.rowsHaveDeleted", survivingRows.some((row) => row.op === "deleted"))
  ctx.checks.equal("delete.integrity", ctx.sentinel.integrity(created.id), null)
  const head = ctx.sentinel.head(created.id)
  ctx.checks.equal("delete.headVersion", head?.version, 1)
  ctx.checks.equal("delete.headSeq", head?.seq, survivingRows[survivingRows.length - 1]?.seq)

  const afterDelete = await startObservation(ctx, ctx.projectB, created.id, "none")
  requireUnavailable(ctx, "afterDelete", afterDelete.snapshot, "session-missing")
  const afterDeleteClosed = await closeObservation(ctx, ctx.projectB, afterDelete.observationID)
  ctx.checks.equal("afterDelete.close", afterDeleteClosed.closed, true)
  return created.id
}

async function runLifecycle(ctx: ScenarioContext): Promise<string> {
  const lifecycle = await ctx.api.createSession({
    directory: ctx.projectA,
    title: "watchdog-64 observation lifecycle",
  })
  ctx.checks.equal("lifecycle.location", lifecycle.directory, ctx.projectA)

  const preAborted = await startObservation(ctx, ctx.projectA, lifecycle.id, "pre-aborted")
  ctx.checks.equal("preAborted.flag", preAborted.abortedBefore, true)
  requireUnavailable(ctx, "preAborted", preAborted.snapshot, "unsupported")
  ctx.checks.equal("preAborted.boot", preAborted.snapshot.boot, "")
  ctx.checks.equal("preAborted.incarnation", preAborted.snapshot.incarnation, "")
  const preClosed = await closeObservation(ctx, ctx.projectA, preAborted.observationID)
  ctx.checks.equal("preAborted.close", preClosed.closed, true)

  const aborted = await startObservation(ctx, ctx.projectA, lifecycle.id, "iterate")
  const abortedSnapshot = requireAvailable(ctx, "abort.before", aborted.snapshot)
  ctx.checks.equal("abort.before.execution", abortedSnapshot.execution, idleExecution)
  const abortReader = new ObservationReader(ctx, ctx.projectA, aborted.observationID)
  await ctx.rpcAt(ctx.projectA).call("abort", { observationID: aborted.observationID })
  const afterAbort = await abortReader.waitDone(5_000)
  ctx.checks.add("abort.ended", afterAbort.done || afterAbort.error !== null, {
    done: afterAbort.done,
    error: afterAbort.error,
  })
  const abortClosed = await closeObservation(ctx, ctx.projectA, aborted.observationID)
  ctx.checks.equal("abort.close", abortClosed.closed, true)

  // Delete is an immediate zero-model barrier. It exercises the iterator
  // return path on a real event and the close-before-observation path on a
  // deleted Session.
  const returnedSession = await ctx.api.createSession({
    directory: ctx.projectA,
    title: "watchdog-64 observation return source",
  })
  const returned = await startObservation(ctx, ctx.projectA, returnedSession.id, "return-after-first")
  const returnedSnapshot = requireAvailable(ctx, "return.before", returned.snapshot)
  const returnReader = new ObservationReader(ctx, ctx.projectA, returned.observationID)
  await ctx.api.remove(returnedSession.id)
  const afterReturn = await returnReader.waitReturned(8_000)
  ctx.checks.equal("return.returned", afterReturn.returned, true)
  ctx.checks.add("return.eventCount", afterReturn.count === 1, afterReturn.count)
  ctx.checks.equal("return.boot", returnReader.events[0]?.boot, returnedSnapshot.boot)
  ctx.checks.add(
    "return.barrier",
    returnReader.events[0]?.cursor.kind === "barrier" &&
      returnReader.events[0]?.cursor.event === "session.deleted",
    returnReader.events[0]?.cursor,
  )
  const afterReturnSettled = await returnReader.settle(500)
  ctx.checks.equal("return.noLateEvents", afterReturnSettled.count, 1)
  const returnClosed = await closeObservation(ctx, ctx.projectA, returned.observationID)
  ctx.checks.equal("return.close", returnClosed.closed, true)

  const neverSession = await ctx.api.createSession({
    directory: ctx.projectA,
    title: "watchdog-64 observation closed source",
  })
  const neverIterated = await startObservation(ctx, ctx.projectA, neverSession.id, "none")
  const neverSnapshot = requireAvailable(ctx, "neverIterated", neverIterated.snapshot)
  ctx.checks.equal("neverIterated.execution", neverSnapshot.execution, idleExecution)
  const neverClosed = await closeObservation(ctx, ctx.projectA, neverIterated.observationID)
  ctx.checks.equal("neverIterated.close", neverClosed.closed, true)
  const neverClosedAgain = await closeObservation(ctx, ctx.projectA, neverIterated.observationID)
  ctx.checks.equal("neverIterated.closeAgain", neverClosedAgain.already, true)
  const neverReader = new ObservationReader(ctx, ctx.projectA, neverIterated.observationID)
  await ctx.api.remove(neverSession.id)
  const neverSettled = await neverReader.settle(500)
  ctx.checks.equal("neverIterated.noLateEvents", neverSettled.count, 0)
  ctx.checks.equal("neverIterated.closed", neverSettled.closed, true)

  ctx.sessions.lifecycle = lifecycle.id
  return lifecycle.id
}

async function runEviction(ctx: ScenarioContext, sessionID: string): Promise<{ boot: string; incarnation: string }> {
  const before = await waitHello(ctx, ctx.projectA)
  const observation = await startObservation(ctx, ctx.projectA, sessionID, "iterate")
  const snapshot = requireAvailable(ctx, "evict.before", observation.snapshot)

  await ctx.api.evictLocation(ctx.projectA)
  const cleanup = await waitForProbeLogEntry(
    ctx.logPath,
    (entry) => entry.kind === "cleanup" && entry.pluginID === before.pluginID,
    8_000,
    sleep,
  )
  ctx.checks.add("evict.cleanupLogged", cleanup !== undefined, cleanup?.observations ?? null)
  ctx.checks.add("evict.cleanupHadObservation", (cleanup?.observations ?? 0) >= 1, cleanup?.observations ?? null)

  // An RPC call can itself boot the evicted location. Either answer is evidence
  // that the old plugin instance is gone: an unavailable RPC, or a hello from a
  // different plugin id.
  let replaced = false
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    try {
      const hello = projectHello(await ctx.rpcAt(ctx.projectA).call("hello", {}))
      if (hello.ok && hello.value.pluginID !== before.pluginID) {
        replaced = true
        break
      }
    } catch (error) {
      if (error instanceof ProbeRpcError) {
        replaced = true
        break
      }
      throw error
    }
    await sleep(100)
  }
  ctx.checks.add("evict.pluginReplaced", replaced)

  await ctx.api.loadLocation(ctx.projectA)
  const after = await waitHello(ctx, ctx.projectA, { notPluginID: before.pluginID })
  ctx.checks.add("evict.newPlugin", after.pluginID !== before.pluginID)
  ctx.checks.equal("evict.version", after.version, WATCH64_ARTIFACT.version)
  ctx.checks.equal("evict.directory", after.directory, ctx.projectA)

  const reopened = await startObservation(ctx, ctx.projectA, sessionID, "none")
  const reopenedSnapshot = requireAvailable(ctx, "evict.after", reopened.snapshot)
  ctx.checks.add(
    "evict.baselineInvalidated",
    reopenedSnapshot.boot !== snapshot.boot || reopenedSnapshot.incarnation !== snapshot.incarnation,
    { bootBefore: snapshot.boot, bootAfter: reopenedSnapshot.boot, incarnationBefore: snapshot.incarnation, incarnationAfter: reopenedSnapshot.incarnation },
  )
  ctx.checks.equal("evict.execution", reopenedSnapshot.execution, idleExecution)
  ctx.checks.equal("evict.integrity", ctx.sentinel.integrity(sessionID), null)
  const closed = await closeObservation(ctx, ctx.projectA, reopened.observationID)
  ctx.checks.equal("evict.close", closed.closed, true)

  return { boot: snapshot.boot, incarnation: snapshot.incarnation }
}

export async function runCoreScenarios(ctx: ScenarioContext): Promise<CoreFacts> {
  const helloA = await waitHello(ctx, ctx.projectA)
  const helloB = await waitHello(ctx, ctx.projectB)
  const helloC = await waitHello(ctx, ctx.projectC)
  ctx.checks.equal("hello.a.version", helloA.version, WATCH64_ARTIFACT.version)
  ctx.checks.equal("hello.a.channel", helloA.channel, WATCH64_ARTIFACT.channel)
  ctx.checks.equal("hello.a.directory", helloA.directory, ctx.projectA)
  ctx.checks.add("hello.a.pid", helloA.pid > 0)
  ctx.checks.equal("hello.b.version", helloB.version, WATCH64_ARTIFACT.version)
  ctx.checks.equal("hello.b.channel", helloB.channel, WATCH64_ARTIFACT.channel)
  ctx.checks.equal("hello.b.directory", helloB.directory, ctx.projectB)
  ctx.checks.equal("hello.c.version", helloC.version, WATCH64_ARTIFACT.version)
  ctx.checks.equal("hello.c.directory", helloC.directory, ctx.projectC)
  ctx.checks.add("hello.distinctPlugins", helloA.pluginID !== helloB.pluginID && helloB.pluginID !== helloC.pluginID)

  const baseline = await runIdleBaseline(ctx)
  await runMissing(ctx)
  const barrier = await runMoveAndDelete(ctx)
  const lifecycle = await runLifecycle(ctx)
  const baselineFacts = await runEviction(ctx, lifecycle)

  return {
    baselineSessionID: baseline,
    barrierSessionID: barrier,
    lifecycleSessionID: lifecycle,
    boot: baselineFacts.boot,
    incarnation: baselineFacts.incarnation,
    pid: helloA.pid,
  }
}

