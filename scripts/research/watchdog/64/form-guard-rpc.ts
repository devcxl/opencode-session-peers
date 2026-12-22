/** Private RPC client for the W10 form-guard research scaffold. */

import { FORM_GUARD_RPC_ID } from "./form-guard-contract.ts"
import { ProbeRpcError, probeRpcUrl } from "./rpc.ts"

const USERNAME = "opencode"

export interface FormGuardRpc {
  call(method: string, input: unknown): Promise<unknown>
}

export function createFormGuardRpc(
  baseUrl: string,
  password: string,
  directory: string,
  fetchImpl: typeof fetch = fetch,
): FormGuardRpc {
  const authorization = `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`
  return {
    async call(method, input) {
      const response = await fetchImpl(probeRpcUrl(baseUrl, FORM_GUARD_RPC_ID, method, directory), {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      if (!response.ok) {
        throw new ProbeRpcError(response.status, null, `form-guard RPC ${method} answered ${response.status}`)
      }
      if (text.length === 0) {
        throw new ProbeRpcError(response.status, null, `form-guard RPC ${method} returned no body`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new ProbeRpcError(response.status, null, `form-guard RPC ${method} returned invalid JSON`)
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new ProbeRpcError(response.status, null, `form-guard RPC ${method} returned a non-object envelope`)
      }
      return (parsed as Record<string, unknown>)["output"]
    },
  }
}
