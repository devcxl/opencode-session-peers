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

/** A non-JSON body must not echo a body excerpt into an error message. */
export class HostApiParseError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
  ) {
    super(`${method} ${path} returned invalid JSON`)
    this.name = "HostApiParseError"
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
  /** The host's direct-parent fact, absent for a root session. */
  readonly parentID: string | null
}

export interface SessionCreateInput {
  /** Required for a root session; ignored by the host when parentID is set. */
  readonly directory?: string
  readonly title: string
  /** Creates a linked one-hop child at the parent's location. */
  readonly parentID?: string
  /** The harness stub model, so a probe-created child can start a real turn. */
  readonly model?: { readonly providerID: string; readonly id: string }
}

/**
 * The frozen public create payload. A parentID derives the location from the
 * parent; the host rejects a parentID that does not exist.
 */
export function sessionCreatePayload(input: SessionCreateInput): Record<string, unknown> {
  return {
    title: input.title,
    ...(input.model === undefined ? {} : { model: { providerID: input.model.providerID, id: input.model.id } }),
    ...(input.parentID === undefined
      ? { location: { directory: input.directory } }
      : { parentID: input.parentID }),
  }
}

/** The normal move-control DTO: a destination only, never a prompt or delivery override. */
export function movePayload(directory: string): { readonly directory: string } {
  return { directory }
}

/** The public permission ruleset shape accepted by PATCH /api/session/:id. */
export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface PermissionCreateInput {
  readonly id?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
}

export interface PermissionRef {
  readonly id: string
  readonly action: string
}

export interface PermissionCreated {
  readonly id: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface FormFieldInput {
  readonly key: string
  readonly type: "string"
  readonly title: string
  readonly required?: boolean
}

export interface FormCreateInput {
  readonly id?: string
  readonly title: string
  readonly fields: readonly FormFieldInput[]
}

export interface FormRef {
  readonly id: string
  readonly title: string
}

export interface FormDetail {
  readonly id: string
  readonly status: "pending" | "answered" | "cancelled"
}

export interface FormFieldDetail {
  readonly key: string
  readonly type: string
  readonly title: string | null
}

export interface FormDetailWithFields extends FormDetail {
  readonly fields: readonly FormFieldDetail[]
}

/** Pure payloads, exported so tests pin the public shape without HTTP. */
export function sessionPermissionsPayload(rules: readonly PermissionRule[]): {
  readonly permissions: readonly PermissionRule[]
} {
  return { permissions: rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect })) }
}

export function permissionCreatePayload(input: PermissionCreateInput): Record<string, unknown> {
  return {
    ...(input.id === undefined ? {} : { id: input.id }),
    action: input.action,
    resources: [...input.resources],
    ...(input.save === undefined ? {} : { save: [...input.save] }),
  }
}

export function permissionReplyPayload(decision: "once" | "always" | "reject"): { readonly decision: string } {
  return { decision }
}

export function formCreatePayload(input: FormCreateInput): Record<string, unknown> {
  return {
    ...(input.id === undefined ? {} : { id: input.id }),
    title: input.title,
    fields: input.fields.map((field) => ({
      key: field.key,
      type: field.type,
      title: field.title,
      ...(field.required === undefined ? {} : { required: field.required }),
    })),
  }
}

export function formReplyPayload(answer: Readonly<Record<string, string>>): {
  readonly answer: Readonly<Record<string, string>>
} {
  return { answer }
}

export function sessionPermissionsPath(sessionID: string): string {
  return `/api/session/${encodeURIComponent(sessionID)}`
}

export function permissionCollectionPath(sessionID: string): string {
  return `/api/session/${encodeURIComponent(sessionID)}/permission`
}

export function permissionItemPath(sessionID: string, requestID: string): string {
  return `${permissionCollectionPath(sessionID)}/${encodeURIComponent(requestID)}`
}

export function permissionReplyPath(sessionID: string, requestID: string): string {
  return `${permissionItemPath(sessionID, requestID)}/reply`
}

export function formCollectionPath(sessionID: string): string {
  return `/api/session/${encodeURIComponent(sessionID)}/form`
}

export function formItemPath(sessionID: string, formID: string): string {
  return `${formCollectionPath(sessionID)}/${encodeURIComponent(formID)}`
}

export function formReplyPath(sessionID: string, formID: string): string {
  return `${formItemPath(sessionID, formID)}/reply`
}

export interface HostApi {
  createSession(input: SessionCreateInput): Promise<SessionRef>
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
  setSessionPermissions(sessionID: string, rules: readonly PermissionRule[], directory: string): Promise<void>
  createPermission(sessionID: string, input: PermissionCreateInput, directory: string): Promise<PermissionCreated>
  listPermissions(sessionID: string, directory: string): Promise<readonly PermissionRef[]>
  getPermission(sessionID: string, requestID: string, directory: string): Promise<PermissionRef>
  replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    directory: string,
  ): Promise<void>
  createForm(sessionID: string, input: FormCreateInput, directory: string): Promise<FormRef>
  listForms(sessionID: string, directory: string): Promise<readonly FormRef[]>
  getForm(sessionID: string, formID: string, directory: string): Promise<FormDetail>
  /** The same detail plus field keys/types, needed to answer a real question form. */
  getFormDetail(sessionID: string, formID: string, directory: string): Promise<FormDetailWithFields>
  replyForm(sessionID: string, formID: string, answer: Readonly<Record<string, string>>, directory: string): Promise<void>
  cancelForm(sessionID: string, formID: string, directory: string): Promise<void>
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

const effectAt = (value: unknown, path: string): "allow" | "deny" | "ask" => {
  if (value !== "allow" && value !== "deny" && value !== "ask")
    throw new Error(`${path} must be allow, deny or ask`)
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
    if (text.length === 0) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new HostApiParseError(method, path)
    }
  }

  return {
    async createSession(input) {
      const data = recordAt(
        dataAt(
          await request("POST", "/api/session", {
            body: sessionCreatePayload(input),
            ...(input.directory === undefined ? {} : { directory: input.directory }),
          }),
        ),
        "session",
      )
      return {
        id: stringAt(data["id"], "session.id"),
        directory: stringAt(recordAt(data["location"], "session.location")["directory"], "session.location.directory"),
        parentID: typeof data["parentID"] === "string" && data["parentID"].length > 0 ? data["parentID"] : null,
      }
    },

    async getSession(id) {
      const data = recordAt(dataAt(await request("GET", `/api/session/${encodeURIComponent(id)}`)), "session")
      return {
        id: stringAt(data["id"], "session.id"),
        directory: stringAt(recordAt(data["location"], "session.location")["directory"], "session.location.directory"),
        parentID: typeof data["parentID"] === "string" && data["parentID"].length > 0 ? data["parentID"] : null,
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

    async setSessionPermissions(sessionID, rules, directory) {
      await request("PATCH", sessionPermissionsPath(sessionID), {
        body: sessionPermissionsPayload(rules),
        directory,
      })
    },

    async createPermission(sessionID, input, directory) {
      const data = recordAt(
        dataAt(await request("POST", permissionCollectionPath(sessionID), {
          body: permissionCreatePayload(input),
          directory,
        })),
        "permission",
      )
      return {
        id: stringAt(data["id"], "permission.id"),
        effect: effectAt(data["effect"], "permission.effect"),
      }
    },

    async listPermissions(sessionID, directory) {
      const data = dataAt(await request("GET", permissionCollectionPath(sessionID), { directory }))
      if (!Array.isArray(data)) throw new Error("permission list must be an array")
      return data.map((item, index) => {
        const source = recordAt(item, `permission[${index}]`)
        return {
          id: stringAt(source["id"], `permission[${index}].id`),
          action: stringAt(source["action"], `permission[${index}].action`),
        }
      })
    },

    async getPermission(sessionID, requestID, directory) {
      const data = recordAt(
        dataAt(await request("GET", permissionItemPath(sessionID, requestID), { directory })),
        "permission",
      )
      return {
        id: stringAt(data["id"], "permission.id"),
        action: stringAt(data["action"], "permission.action"),
      }
    },

    async replyPermission(sessionID, requestID, decision, directory) {
      await request("POST", permissionReplyPath(sessionID, requestID), {
        body: permissionReplyPayload(decision),
        directory,
      })
    },

    async createForm(sessionID, input, directory) {
      const data = recordAt(
        dataAt(await request("POST", formCollectionPath(sessionID), {
          body: formCreatePayload(input),
          directory,
        })),
        "form",
      )
      return {
        id: stringAt(data["id"], "form.id"),
        title: stringAt(data["title"], "form.title"),
      }
    },

    async listForms(sessionID, directory) {
      const data = dataAt(await request("GET", formCollectionPath(sessionID), { directory }))
      if (!Array.isArray(data)) throw new Error("form list must be an array")
      return data.map((item, index) => {
        const source = recordAt(item, `form[${index}]`)
        return {
          id: stringAt(source["id"], `form[${index}].id`),
          title: stringAt(source["title"], `form[${index}].title`),
        }
      })
    },

    async getForm(sessionID, formID, directory) {
      const data = recordAt(
        dataAt(await request("GET", formItemPath(sessionID, formID), { directory })),
        "form",
      )
      const state = recordAt(data["state"], "form.state")
      const status = state["status"]
      if (status !== "pending" && status !== "answered" && status !== "cancelled")
        throw new Error("form.state.status has an unknown value")
      return {
        id: stringAt(data["id"], "form.id"),
        status,
      }
    },

    async getFormDetail(sessionID, formID, directory) {
      const data = recordAt(
        dataAt(await request("GET", formItemPath(sessionID, formID), { directory })),
        "form",
      )
      const state = recordAt(data["state"], "form.state")
      const status = state["status"]
      if (status !== "pending" && status !== "answered" && status !== "cancelled")
        throw new Error("form.state.status has an unknown value")
      const fields = Array.isArray(data["fields"]) ? data["fields"] : []
      return {
        id: stringAt(data["id"], "form.id"),
        status,
        fields: fields.map((field, index) => {
          const source = recordAt(field, `form.fields[${index}]`)
          return {
            key: stringAt(source["key"], `form.fields[${index}].key`),
            type: stringAt(source["type"], `form.fields[${index}].type`),
            title:
              typeof source["title"] === "string" && source["title"].length > 0 ? source["title"] : null,
          }
        }),
      }
    },

    async replyForm(sessionID, formID, answer, directory) {
      await request("POST", formReplyPath(sessionID, formID), {
        body: formReplyPayload(answer),
        directory,
      })
    },

    async cancelForm(sessionID, formID, directory) {
      await request("DELETE", formItemPath(sessionID, formID), { directory })
    },
  }
}
