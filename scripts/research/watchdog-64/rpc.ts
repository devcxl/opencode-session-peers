/**
 * HTTP client for the probe plugin's test-only RPC.
 *
 * The host route is `POST /api/rpc/:rpcID/:method`, authenticated with the
 * throwaway instance password. The requested location is a query parameter so
 * two scratch projects can hold independent plugin instances.
 *
 * Request bodies contain only session ids and probe control fields; responses
 * are bounded metadata from `protocol.ts`. Neither is printed.
 */

import { PROBE_RPC_ID } from "./probe-plugin/protocol.ts"

const USERNAME = "opencode"

export class ProbeRpcError extends Error {
  constructor(
    readonly status: number,
    readonly type: string | null,
    message: string,
  ) {
    super(message)
    this.name = "ProbeRpcError"
  }
}

export interface ProbeRpc {
  call(method: string, input: unknown): Promise<unknown>
}

export function probeRpcUrl(baseUrl: string, rpcID: string, method: string, directory: string): URL {
  const url = new URL(
    `/api/rpc/${encodeURIComponent(rpcID)}/${encodeURIComponent(method)}`,
    baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
  )
  url.searchParams.set("location[directory]", directory)
  return url
}

function errorType(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>
      if (typeof record["type"] === "string") return record["type"]
      if (typeof record["_tag"] === "string") return record["_tag"]
    }
  } catch {
    // A non-JSON error body has no type; the status is still evidence.
  }
  return null
}

export function createProbeRpc(
  baseUrl: string,
  password: string,
  directory: string,
  fetchImpl: typeof fetch = fetch,
): ProbeRpc {
  const authorization = `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`
  return {
    async call(method, input) {
      const response = await fetchImpl(probeRpcUrl(baseUrl, PROBE_RPC_ID, method, directory), {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      if (!response.ok) {
        throw new ProbeRpcError(
          response.status,
          errorType(text),
          `probe RPC ${method} answered ${response.status}`,
        )
      }
      if (text.length === 0) throw new ProbeRpcError(response.status, null, `probe RPC ${method} returned no body`)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new ProbeRpcError(response.status, null, `probe RPC ${method} returned invalid JSON`)
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new ProbeRpcError(response.status, null, `probe RPC ${method} returned a non-object envelope`)
      return (parsed as Record<string, unknown>)["output"]
    },
  }
}
