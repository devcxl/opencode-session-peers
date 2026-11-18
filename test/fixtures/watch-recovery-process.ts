/**
 * Private test worker. It opens only the scratch ledger supplied on stdin.
 * Challenge material never appears on stdout/stderr or in process arguments.
 */
import { createInterface } from "node:readline"
import { openWatchLedger, type WatchLedger } from "../../src/watch/ledger.ts"

interface Input {
  readonly path: string
  readonly confirm: Parameters<WatchLedger["confirmRecovery"]>[0]
}

const lines = createInterface({ input: process.stdin })
const iterator = lines[Symbol.asyncIterator]()
let ledger: WatchLedger | undefined
try {
  const first = await iterator.next()
  if (first.done) throw new Error("missing test input")
  const input = JSON.parse(first.value) as Input
  const opened = openWatchLedger({
    path: input.path,
    busyTimeoutMs: 2_000,
    openAttempts: 20,
    now: () => 1_001,
  })
  if (!opened.ok) throw new Error("test ledger did not open")
  ledger = opened.ledger
  process.stdout.write(`${JSON.stringify({ kind: "ready", pid: process.pid })}\n`)
  const command = await iterator.next()
  if (command.done || command.value !== "confirm") throw new Error("missing release")
  const result = ledger.confirmRecovery(input.confirm)
  process.stdout.write(`${JSON.stringify({
    kind: "result",
    ok: result.ok,
    code: result.ok ? null : result.code,
  })}\n`)
} catch {
  // Do not serialize thrown errors: they may contain private input.
  process.stdout.write('{"kind":"failed"}\n')
  process.exitCode = 1
} finally {
  ledger?.close()
  lines.close()
  process.stdin.destroy()
}
