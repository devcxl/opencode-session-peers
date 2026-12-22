/**
 * Offline W10 tracked-start/cleanup tests. No process is spawned for real.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { InstanceLedger } from "../scripts/research/watchdog/64/cleanup.ts"
import type { InstanceHandle } from "../scripts/harness/instance.ts"
import { finalizeScratch } from "../scripts/research/watchdog/64/form-guard-report.ts"
import {
  awaitFormGuardBoot,
  cleanupTrackedPhase,
  spawnFormGuardInstance,
  stopFormGuardInstance,
  type FormGuardStartDeps,
} from "../scripts/research/watchdog/64/form-guard-start.ts"

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function layout(): { root: string; database: string; serverLog: string } {
  const root = mkdtempSync(join(tmpdir(), "watchdog-64-w10-start-"))
  scratch.push(root)
  return { root, database: join(root, "data", "opencode", "db.sqlite"), serverLog: join(root, "server.log") }
}

function deps(overrides: Partial<FormGuardStartDeps> = {}): FormGuardStartDeps {
  return {
    pickPort: async () => 4567,
    spawn: (() => ({ pid: 4242, exitCode: null })) as unknown as FormGuardStartDeps["spawn"],
    waitBoot: async () => undefined,
    exists: () => true,
    isAlive: () => false,
    isPortOpen: async () => false,
    sleep: async () => undefined,
    ...overrides,
  }
}

describe("the W10 tracked start adapter", () => {
  test("registers the handle before boot and retries the same tracked PID/port after a failed stop", async () => {
    const target = layout()
    let portChecks = 0
    const stopDeps = deps({
      waitBoot: async () => {
        throw new Error("boot-failed")
      },
      isAlive: () => false,
      isPortOpen: async () => {
        portChecks += 1
        return portChecks === 1
      },
    })
    const spawned = await spawnFormGuardInstance(
      { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
      stopDeps,
    )
    const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())
    ledger.add("candidate", spawned.handle)
    expect(ledger.records).toHaveLength(1)
    expect(ledger.records[0]?.handle.pid).toBe(4242)
    expect(ledger.records[0]?.handle.port).toBe(4567)

    await expect(awaitFormGuardBoot(spawned, 10, stopDeps)).rejects.toThrow("boot-failed")
    const cleanup = await cleanupTrackedPhase(ledger, "candidate")
    expect(cleanup.tracked).toBe(true)
    expect(cleanup.confirmed).toBe(true)
    expect(cleanup.rounds).toHaveLength(2)
    expect(cleanup.rounds[0]).toMatchObject({
      confirmed: false,
      state: "unconfirmed",
      stopped: true,
      portClosed: false,
    })
    expect(cleanup.rounds[1]).toMatchObject({
      confirmed: true,
      state: "stopped",
      stopped: true,
      portClosed: true,
    })
    expect(ledger.records[0]?.attempts).toBe(2)
    expect(ledger.records[0]?.handle.pid).toBe(4242)
    expect(ledger.records[0]?.handle.port).toBe(4567)
  })

  test("two unconfirmed rounds keep the same handle tracked and never claim cleanup", async () => {
    const target = layout()
    const stopDeps = deps({
      isAlive: () => false,
      isPortOpen: async () => true,
    })
    const spawned = await spawnFormGuardInstance(
      { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
      stopDeps,
    )
    const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())
    ledger.add("candidate", spawned.handle)

    const cleanup = await cleanupTrackedPhase(ledger, "candidate")
    expect(cleanup.tracked).toBe(true)
    expect(cleanup.confirmed).toBe(false)
    expect(cleanup.rounds).toHaveLength(2)
    for (const round of cleanup.rounds) {
      expect(round).toMatchObject({
        confirmed: false,
        state: "unconfirmed",
        stopped: true,
        portClosed: false,
      })
    }
    expect(ledger.records[0]?.attempts).toBe(2)
    expect(ledger.records[0]?.handle.pid).toBe(4242)
    expect(ledger.records[0]?.handle.port).toBe(4567)
    expect(ledger.unconfirmed).toHaveLength(1)
    expect(
      finalizeScratch({
        scratchRoot: target.root,
        confirmed: cleanup.confirmed,
        keep: false,
        runOk: cleanup.confirmed,
      }),
    ).toMatchObject({ removed: false, retained: true, error: null })
  })

  test("a first-round confirmed stop is not retried", async () => {
    let calls = 0
    const handle = {
      pid: 4242,
      port: 4567,
      url: "http://127.0.0.1:4567",
      password: "pw",
      layout: {} as never,
      log: () => "",
      stop: async () => {
        calls += 1
        return { stopped: true, portClosed: true, observed: "clean" }
      },
    } as InstanceHandle
    const ledger = new InstanceLedger<InstanceHandle>((entry) => entry.stop())
    ledger.add("candidate", handle)

    const cleanup = await cleanupTrackedPhase(ledger, "candidate")
    expect(cleanup.confirmed).toBe(true)
    expect(cleanup.rounds).toHaveLength(1)
    expect(cleanup.rounds[0]).toMatchObject({ confirmed: true, state: "stopped", portClosed: true })
    expect(calls).toBe(1)
  })

  test("the cleanup helper never stops a handle outside the requested tracked phase", async () => {
    const stopped: number[] = []
    const handle = (pid: number): InstanceHandle =>
      ({
        pid,
        port: pid,
        url: `http://127.0.0.1:${pid}`,
        password: "pw",
        layout: {} as never,
        log: () => "",
        stop: async () => {
          stopped.push(pid)
          return { stopped: false, portClosed: false, observed: "synthetic" }
        },
      }) as InstanceHandle
    const ledger = new InstanceLedger<InstanceHandle>((entry) => entry.stop())
    ledger.add("candidate", handle(4242))
    ledger.add("other", handle(9999))

    const cleanup = await cleanupTrackedPhase(ledger, "candidate")
    expect(cleanup.rounds).toHaveLength(2)
    expect(stopped).toEqual([4242, 4242])
    expect(ledger.records.find((entry) => entry.phase === "other")?.state).toBe("running")
    await expect(cleanupTrackedPhase(ledger, "missing")).resolves.toMatchObject({ tracked: false, rounds: [] })
  })

  test("no spawn is distinct from a spawned but unconfirmed process", async () => {
    const target = layout()
    const stopDeps = deps({
      spawn: (() => {
        throw new Error("spawn-failed")
      }) as unknown as FormGuardStartDeps["spawn"],
    })
    await expect(
      spawnFormGuardInstance(
        { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
        stopDeps,
      ),
    ).rejects.toMatchObject({ name: "FormGuardSpawnError", code: "spawn-failed" })
    const ledger = new InstanceLedger<InstanceHandle>((handle) => handle.stop())
    expect(ledger.records).toEqual([])

    const noPid = deps({
      spawn: (() => ({ exitCode: null })) as unknown as FormGuardStartDeps["spawn"],
    })
    await expect(
      spawnFormGuardInstance(
        { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
        noPid,
      ),
    ).rejects.toMatchObject({ name: "FormGuardSpawnError", code: "spawn-no-pid" })
    expect(ledger.records).toEqual([])
  })

  test("an asynchronous child error is captured and becomes a boot failure, not a crash", async () => {
    const target = layout()
    class FakeChild extends EventEmitter {
      pid: number | undefined = 4242
      exitCode: number | null = null
    }
    const child = new FakeChild()
    const spawned = await spawnFormGuardInstance(
      { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
      deps({ spawn: (() => child) as unknown as FormGuardStartDeps["spawn"] }),
    )
    // Emitting after the listener is attached must not throw an unhandled error.
    child.emit("error", new Error("spawn-refused"))
    expect(spawned.spawnError()).not.toBeNull()
    await expect(awaitFormGuardBoot(spawned, 10, deps())).rejects.toMatchObject({
      name: "FormGuardSpawnError",
      code: "spawn-error",
    })

    const duringBoot = new FakeChild()
    const second = await spawnFormGuardInstance(
      { layout: target as never, password: "pw", opencodeBin: "/fake/opencode", bootTimeoutMs: 10, env: {} },
      deps({ spawn: (() => duringBoot) as unknown as FormGuardStartDeps["spawn"] }),
    )
    await expect(
      awaitFormGuardBoot(
        second,
        10,
        deps({
          waitBoot: async () => {
            duringBoot.emit("error", new Error("spawn-refused-during-boot"))
            return undefined
          },
        }),
      ),
    ).rejects.toMatchObject({ name: "FormGuardSpawnError", code: "spawn-error" })
  })

  test("stopFormGuardInstance reports port-open separately from process death", async () => {
    const stopped = await stopFormGuardInstance(4242, 4567, deps({ isAlive: () => false, isPortOpen: async () => true }))
    expect(stopped).toMatchObject({ stopped: true, portClosed: false })
    const clean = await stopFormGuardInstance(4242, 4567, deps({ isAlive: () => false, isPortOpen: async () => false }))
    expect(clean).toMatchObject({ stopped: true, portClosed: true })
  })
})
