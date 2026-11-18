/**
 * The public host HTTP calls the probe needs.
 *
 * Everything here is a documented host route. No route reads plugin storage,
 * the host database or credentials. Responses that carry input payloads (for
 * example `session.prompt`) are narrowed to ids and delivery fields before they
 * leave this module, so prompt text cannot reach the report.
 */

const USERNAME = "opencode"

export class HostApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
  ) {
    super(`${method} ${path} answered ${status}`)
    this.name = "HostApiError"
  }
}

export interface EnqueuedInput {
  readonly id: string
  readonly type: string
  readonly delivery: string
}

export interface InboxItem {
  readonly id: string
  readonly type: string
  readonly delivery: string
}

export interface SessionRef {
  readonly id: string
  readonly directory: string
}

/** The normal move-control DTO: a destination only, never a prompt or delivery override. */
export function movePayload(directory: string): { readonly directory: string } {
  return { directory }
}

export interface HostApi {
  createSession(input: { directory: string; title: string }): Promise<SessionRef>
  getSession(id: string): Promise<SessionRef>
  prompt(input: {
    sessionID: string
    text: string
    delivery: "steer" | "queue"
    resume: boolean
  }): Promise<EnqueuedInput>
  inbox(sessionID: string): Promise<readonly InboxItem[]>
  patchInbox(sessionID: string, inboxID: string, delivery: "steer" | "queue"): Promise<void>
  cancelInbox(sessionID: string, inboxID: string): Promise<void>
  move(sessionID: string, directory: string): Promise<void>
  remove(sessionID: string): Promise<void>
  loadLocation(directory: string): Promise<void>
  evictLocation(directory: string): Promise<void>
}

const recordAt = (value: unknown, path: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${path} must be an object`)
  return value as Record<string, unknown>
}

const dataAt = (value: unknown): unknown => recordAt(value, "response")["data"]

const stringAt = (value: unknown, path: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} must be a non-empty string`)
  return value
}

export function createHostApi(baseUrl: string, password: string, fetchImpl: typeof fetch = fetch): HostApi {
  const authorization = `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`

  async function request(
    method: string,
    path: string,
    options?: { readonly body?: unknown; readonly directory?: string },
  ): Promise<unknown> {
    const headers: Record<string, string> = { authorization }
    if (options?.body !== undefined) headers["content-type"] = "application/json"
    if (options?.directory !== undefined) headers["x-opencode-directory"] = options.directory
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    if (!response.ok) throw new HostApiError(response.status, method, path)
    return text.length === 0 ? null : JSON.parse(text)
  }

  return {
    async createSession(input) {
      const data = recordAt(
        dataAt(
          await request("POST", "/api/session", {
            body: { location: { directory: input.directory }, title: input.title },
            directory: input.directory,
          }),
        ),
        "session",
      )
      return {
        id: stringAt(data["id"], "session.id"),
        directory: stringAt(recordAt(data["location"], "session.location")["directory"], "session.location.directory"),
      }
    },

    async getSession(id) {
      const data = recordAt(dataAt(await request("GET", `/api/session/${encodeURIComponent(id)}`)), "session")
      return {
        id: stringAt(data["id"], "session.id"),
        directory: stringAt(recordAt(data["location"], "session.location")["directory"], "session.location.directory"),
      }
    },

    async prompt(input) {
      const data = recordAt(
        dataAt(
          await request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/prompt`, {
            body: { text: input.text, delivery: input.delivery, resume: input.resume },
          }),
        ),
        "prompt",
      )
      return {
        id: stringAt(data["id"], "prompt.id"),
        type: stringAt(data["type"], "prompt.type"),
        delivery: stringAt(data["delivery"], "prompt.delivery"),
      }
    },

    async inbox(sessionID) {
      const data = dataAt(await request("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`))
      if (!Array.isArray(data)) throw new Error("inbox must be an array")
      return data.map((item, index) => {
        const record = recordAt(item, `inbox[${index}]`)
        return {
          id: stringAt(record["id"], `inbox[${index}].id`),
          type: stringAt(record["type"], `inbox[${index}].type`),
          delivery: stringAt(record["delivery"], `inbox[${index}].delivery`),
        }
      })
    },

    async patchInbox(sessionID, inboxID, delivery) {
      await request(
        "PATCH",
        `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`,
        { body: { delivery } },
      )
    },

    async cancelInbox(sessionID, inboxID) {
      await request(
        "DELETE",
        `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`,
      )
    },

    async move(sessionID, directory) {
      await request("POST", `/api/session/${encodeURIComponent(sessionID)}/move`, { body: movePayload(directory) })
    },

    async remove(sessionID) {
      await request("DELETE", `/api/session/${encodeURIComponent(sessionID)}`)
    },

    async loadLocation(directory) {
      await request("GET", "/api/model", { directory })
    },

    async evictLocation(directory) {
      await request("DELETE", `/api/debug/location?location%5Bdirectory%5D=${encodeURIComponent(directory)}`)
    },
  }
}
