/**
 * The process-restart scenario: a new boot invalidates the old fence while a
 * cold existing idle Session still baselines exactly.
 */

import { WATCH64_ARTIFACT } from "./artifact.ts"
import {
  checkSnapshotContract,
  closeObservation,
  idleExecution,
  requireAvailable,
  startObservation,
  waitHello,
  type CoreFacts,
  type ScenarioContext,
} from "./scenario-support.ts"

export async function runRestartScenarios(ctx: ScenarioContext, facts: CoreFacts): Promise<void> {
  const hello = await waitHello(ctx, ctx.projectA)
  ctx.checks.equal("restart.version", hello.version, WATCH64_ARTIFACT.version)
  ctx.checks.equal("restart.channel", hello.channel, WATCH64_ARTIFACT.channel)
  ctx.checks.add("restart.newProcess", hello.pid !== facts.pid, { before: facts.pid, after: hello.pid })

  // The idle baseline Session was never moved or deleted: after a new process
  // boot it is the cold existing Session this probe must baseline exactly.
  const observation = await startObservation(ctx, ctx.projectA, facts.baselineSessionID, "none")
  const snapshot = requireAvailable(ctx, "restart", observation.snapshot)
  checkSnapshotContract(ctx, "restart", snapshot)
  ctx.checks.equal("restart.execution", snapshot.execution, idleExecution)
  ctx.checks.equal("restart.location", snapshot.location.directory, ctx.projectA)
  ctx.checks.equal("restart.sessionID", snapshot.sessionID, facts.baselineSessionID)
  ctx.checks.add("restart.bootChanged", snapshot.boot !== facts.boot, { before: facts.boot, after: snapshot.boot })
  ctx.checks.add("restart.incarnationChanged", snapshot.incarnation !== facts.incarnation)
  ctx.checks.equal("restart.inbox", snapshot.inbox.items, [])
  const head = ctx.sentinel.head(facts.baselineSessionID)
  ctx.checks.equal("restart.nextOrdinal", snapshot.inbox.ordinal, (head?.ordinal ?? 0) + 1)
  ctx.checks.equal("restart.integrity", ctx.sentinel.integrity(facts.baselineSessionID), null)
  ctx.checks.add("restart.sessionExists", ctx.sentinel.sessionExists(facts.baselineSessionID))
  const closed = await closeObservation(ctx, ctx.projectA, observation.observationID)
  ctx.checks.equal("restart.close", closed.closed, true)
  ctx.checks.add("restart.lifecycleSessionExists", ctx.sentinel.sessionExists(facts.lifecycleSessionID))

  ctx.checks.equal("restart.deletedSessionGone", ctx.sentinel.sessionExists(facts.barrierSessionID), false)
  const deletedRows = ctx.sentinel.rows(facts.barrierSessionID)
  ctx.checks.add("restart.deletedHistory", deletedRows.length >= 2, deletedRows.length)
  ctx.checks.equal("restart.deletedIntegrity", ctx.sentinel.integrity(facts.barrierSessionID), null)
}

