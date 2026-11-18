/**
 * One-task stopping barrier and bounded drain.
 *
 * Pausing a watch is not shutting the plugin down. This coordinator fences only
 * one task's executor entry and observer cache, persists that task's stopping
 * barrier, and waits only for that task's real executor/sample work. Other
 * tasks keep sampling and following their own gates. A timeout is never a
 * quiescence proof; a later controlled review must restart the stop if needed.
 */

import type { WatchTaskRecord } from "../domain/watch.ts"
import type { CorrectionExecutor } from "./executor.ts"
import type { WatchObserver } from "./observe.ts"
import type { WatchApplication } from "./service.ts"

export interface TaskStopBinding {
  readonly taskID: string
  readonly ownerActivation: string
  readonly generation: number
}

export interface TaskStopReport {
  readonly taskID: string
  readonly barrier: "stored" | "unavailable"
  readonly drained: boolean
  readonly timedOut: boolean
  readonly quiesced: boolean
  readonly reason: string | null
}

export interface TaskStopCoordinator {
  /**
   * The synchronous part fences the task before this returns; the returned
   * promise only drains that task and may write proof. It never awaits a
   * global consumer and never calls the application's closing path.
   */
  begin(task: WatchTaskRecord): Promise<TaskStopReport>
}

export interface TaskStopDeps {
  readonly executor: Pick<CorrectionExecutor, "fenceTask" | "settleTask" | "finalizeTaskQuiescence">
  readonly observer: Pick<WatchObserver, "fenceTask" | "settleTask">
  /** Internal service participant: fences related auth mutations and tracks them. */
  readonly service: Pick<WatchApplication, "fenceTaskForStop" | "settleTaskForStop">
  readonly timeoutMs?: number
  readonly warn?: (message: string) => void
}

export function createTaskStopCoordinator(deps: TaskStopDeps): TaskStopCoordinator {
  const timeoutMs = Math.max(1, Math.trunc(deps.timeoutMs ?? 5_000))
  return {
    begin(task) {
      const binding: TaskStopBinding = {
        taskID: task.taskID,
        ownerActivation: task.ownerActivation,
        generation: task.generation,
      }
      // These run before the promise is returned: a pause has already committed
      // its paused watch state, so no new observation may be trusted from here.
      const barrier = deps.executor.fenceTask(binding)
      deps.observer.fenceTask(binding)
      if (barrier.barrier !== "stored") {
        return Promise.resolve({
          taskID: binding.taskID,
          barrier: barrier.barrier,
          drained: false,
          timedOut: false,
          quiesced: false,
          reason: barrier.reason ?? "the task stopping barrier was not stored",
        })
      }
      const serviceFence = deps.service.fenceTaskForStop({
        taskID: binding.taskID,
        ownerActivation: binding.ownerActivation,
        generation: binding.generation,
      })
      if (!serviceFence.ok) {
        return Promise.resolve({
          taskID: binding.taskID,
          barrier: "stored",
          drained: false,
          timedOut: false,
          quiesced: false,
          reason: serviceFence.reason ?? "a related service participant is unknown; no proof was written",
        })
      }
      return (async (): Promise<TaskStopReport> => {
        const [executorSettled, observerSettled, serviceSettled] = await Promise.all([
          deps.executor.settleTask(binding.taskID, timeoutMs),
          deps.observer.settleTask(binding.taskID, timeoutMs),
          deps.service.settleTaskForStop(binding.taskID, timeoutMs),
        ])
        const drained = executorSettled.drained && observerSettled.drained && serviceSettled.drained
        const timedOut = executorSettled.timedOut || observerSettled.timedOut || serviceSettled.timedOut
        if (!drained || timedOut) {
          const reason = timedOut
            ? "the one-task drain timed out; no quiescence proof was written"
            : "the one-task drain did not settle; no quiescence proof was written"
          deps.warn?.(reason)
          return {
            taskID: binding.taskID,
            barrier: barrier.barrier,
            drained,
            timedOut,
            quiesced: false,
            reason,
          }
        }
        const finalized = await deps.executor.finalizeTaskQuiescence({
          ...binding,
          drained,
          timedOut,
        })
        if (!finalized.quiesced) {
          deps.warn?.(finalized.reason ?? "the one-task quiescence proof was not written")
        }
        return {
          taskID: binding.taskID,
          barrier: barrier.barrier,
          drained,
          timedOut,
          quiesced: finalized.quiesced,
          reason: finalized.reason ?? barrier.reason,
        }
      })()
    },
  }
}
