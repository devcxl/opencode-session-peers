/**
 * Small private-RPC client for the W1 watch research plugin.
 *
 * It addresses a different RPC id from the S1 observation probe and never logs
 * inputs or responses. The harness keeps a prepared challenge only in memory.
 */

import { ProbeRpcError, probeRpcUrl } from "./rpc.ts"
import { WATCH_RPC_ID } from "./watch-plugin/protocol.ts"

const USERNAME = "opencode"

export interface WatchRpc {
  call(method: string, input: unknown): Promise<unknown>
}

export function createWatchRpc(
  baseUrl: string,
  password: string,
  directory: string,
  fetchImpl: typeof fetch = fetch,
): WatchRpc {
  const authorization = `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`
  return {
    async call(method, input) {
      const response = await fetchImpl(probeRpcUrl(baseUrl, WATCH_RPC_ID, method, directory), {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      if (!response.ok)
        throw new ProbeRpcError(response.status, null, `watch probe RPC ${method} answered ${response.status}`)
      if (text.length === 0) throw new ProbeRpcError(response.status, null, `watch probe RPC ${method} returned no body`)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new ProbeRpcError(response.status, null, `watch probe RPC ${method} returned invalid JSON`)
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new ProbeRpcError(response.status, null, `watch probe RPC ${method} returned a non-object envelope`)
      return (parsed as Record<string, unknown>)["output"]
    },
  }
}
