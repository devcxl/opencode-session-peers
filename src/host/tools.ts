/**
 * Tool registration.
 *
 * opencode takes one synchronous transform over a tool editor, and a tool with
 * `codemode: false` is exposed to the model directly (ADR-0003). The adapter
 * turns our tool spec — text for the model, details for the host — into the
 * host's result shape, so no other file has to know it.
 */

import type { Plugin } from "@opencode/plugin"

import type { ActionResult, SessionID } from "../domain/types.ts"

/**
 * Private research-only peer-ask waiter port. It is passed by the host on a
 * tool call, never through the tool input or result. A plain object can fake it;
 * this is not authentication.
 */
export interface PeerAskWaitHandle {
  close(): Promise<void>
}

export interface PeerAskWait {
  open(): Promise<PeerAskWaitHandle>
}

/** Internal sentinel: the property exists but is not a usable capability. */
export const invalidPeerAskWait = Symbol("PeerAskWaitInvalid")
export type PeerAskWaitSelection = PeerAskWait | typeof invalidPeerAskWait

/** One tool call, as the host reports it. */
export interface ToolCall {
  /** The session that invoked the tool. */
  readonly sessionID: SessionID
  /** Cancelled when the invoking turn is interrupted. */
  readonly signal: AbortSignal
  /** Optional private host seam; absent leaves ordinary ask behavior unchanged. */
  readonly peerAskWait?: PeerAskWaitSelection
}

/** A tool as this plugin defines it. */
export interface ToolSpec {
  readonly name: string
  readonly description: string
  /** Plain JSON Schema; the host hands it to the model as written. */
  readonly input: Readonly<Record<string, unknown>>
  readonly handle: (input: unknown, call: ToolCall) => Promise<ActionResult>
}

export interface ToolRegistrar {
  register(spec: ToolSpec): Promise<void>
}

export function toolRegistrar(tool: Pick<Plugin.Context["tool"], "transform">): ToolRegistrar {
  return {
    async register(spec) {
      await tool.transform((editor) => {
        editor.add({
          name: spec.name,
          description: spec.description,
          input: spec.input,
          options: { codemode: false },
          async execute(input, call) {
            const peerAskWait = privatePeerAskWait(call)
            const result = await spec.handle(input, {
              sessionID: call.sessionID,
              signal: call.signal,
              ...(peerAskWait === undefined ? {} : { peerAskWait }),
            })
            const metadata = deliverable(result.details) as Readonly<Record<string, unknown>>
            return {
              content: [{ type: "text" as const, text: result.text }],
              metadata,
            }
          },
        })
      })
    },
  }
}

/** The host's optional private property is read through one narrow shape. */
function privatePeerAskWait(call: unknown): PeerAskWaitSelection | undefined {
  try {
    const value = (call as { readonly experimentalPeerAskWait?: unknown }).experimentalPeerAskWait
    if (value === undefined) return undefined
    if (typeof value !== "object" || value === null) return invalidPeerAskWait
    const open = (value as { readonly open?: unknown }).open
    if (typeof open !== "function") return invalidPeerAskWait
    return value as PeerAskWait
  } catch {
    return invalidPeerAskWait
  }
}

/**
 * `undefined` has no place in tool metadata: measured on opencode 2.0.29, a
 * result whose metadata carries one is never delivered at all — the call stays
 * running and the model sees no output (`docs/research/tool-result-metadata-undefined.md`).
 * JSON's own rule is applied here, at the one place a result leaves the plugin,
 * so no action has to remember it: an `undefined` property is dropped, an
 * `undefined` array element becomes `null`, and plain objects and arrays are
 * walked to any depth. Anything that is not plain data — a `Date`, a class
 * instance — is passed through untouched.
 */
function deliverable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : deliverable(entry)))
  }
  if (!isPlainObject(value)) return value

  const clean: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    clean[key] = deliverable(entry)
  }
  return clean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
