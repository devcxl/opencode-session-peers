/**
 * Shared fake instance helpers for the harness tests.
 *
 * Each test scripts its own routes; this module owns the host envelope, the
 * session route pattern and the transcript message shapes so the three fakes
 * cannot drift apart.
 */

import {
  createClient,
  type HarnessClient,
  type SessionInfo,
  type SessionMessage,
  type SessionToolPart,
} from "../scripts/harness/client.ts"

export interface FakeSession {
  id: string
  directory: string
  title: string
  outcome?: string
  messages: SessionMessage[]
}

export const BEGIN = { created: 0, updated: 0 }

export function sessionInfo(session: FakeSession): SessionInfo {
  return {
    id: session.id,
    title: session.title,
    time: BEGIN,
    location: { directory: session.directory },
    ...(session.outcome === undefined ? {} : { outcome: session.outcome }),
  }
}

export function userMessage(text: string): SessionMessage {
  return { id: "msg_user", type: "user", text }
}

export function toolMessage(
  input: unknown,
  text: string,
  metadata: Readonly<Record<string, unknown>>,
  time?: { ran: number; completed: number },
): SessionMessage {
  const part: SessionToolPart = {
    type: "tool",
    name: "peers",
    state: { status: "completed", input, content: [{ type: "text", text }], metadata },
    ...(time === undefined ? {} : { time }),
  }
  return { id: "msg_tool", type: "assistant", content: [part] }
}

export interface FakeRequest {
  readonly method: string
  readonly path: string
  /** Set when the path is `/api/session/<id>` or one of its subroutes. */
  readonly sessionID?: string
  readonly body?: Record<string, unknown>
}

/** Build a HarnessClient over a scripted handler; responses use the host envelope. */
export function fakeClient(serve: (request: FakeRequest) => unknown): HarnessClient {
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>)
    const match = /^\/api\/session\/([^/]+)(\/prompt|\/context)?$/.exec(url.pathname)
    const data = serve({
      method: init?.method ?? "GET",
      path: url.pathname,
      ...(match === null ? {} : { sessionID: match[1]! }),
      ...(body === undefined ? {} : { body }),
    })
    return new Response(JSON.stringify({ data }), { status: 200 })
  }
  return createClient("http://instance.invalid", "fake-password", fetchImpl as typeof fetch)
}
