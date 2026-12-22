/**
 * The stub model the harness drives its offline pass through.
 *
 * It is not a model: it is a script that answers the OpenAI chat-completions
 * shape the host's openai-compatible provider speaks. The answer is a pure
 * function of the request, so two runs of the pass see the same turn:
 *
 *   - a conversation whose last user turn carries a directive and has no tool
 *     result yet gets exactly one tool call: `peers` with action "send", "ask"
 *     or "list", or "reply" for the directive a peer reads in a question;
 *   - the same conversation after the tool result, or any conversation without
 *     a directive, gets a fixed final text.
 *
 * The directive is text the harness itself writes — into the prompt it sends,
 * or into the question the peer receives — which keeps the script's input the
 * only thing that decides the output.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/** Marks the prompt whose turn must call `peers` with `send`; written by the harness. */
export const STUB_SEND_DIRECTIVE = "HARNESS_STUB_SEND"

/** Marks the prompt whose turn must call `peers` with `ask`; written by the harness. */
export const STUB_ASK_DIRECTIVE = "HARNESS_STUB_ASK"

/**
 * Marks the question a peer must answer. The harness writes it as the ask's
 * message, so the peer never sees the prompt the asker was given: it reads the
 * token where a reader would, inside the delivered question, and replies.
 */
export const STUB_REPLY_DIRECTIVE = "HARNESS_STUB_REPLY"

/** Marks a prompt whose turn must ask `peers` for the roster instead. */
export const STUB_LIST_DIRECTIVE = "HARNESS_STUB_LIST"

/**
 * Marks a prompt whose model response stays open until the probe releases it.
 * The turn is genuinely in flight at the host while the stub waits; this is a
 * scripted delay, not a fake host call.
 */
export const STUB_HOLD_DIRECTIVE = "HARNESS_STUB_HOLD"

/**
 * Marks a prompt whose turn must call the host tool named on the directive.
 * The arguments follow as one base64url-encoded JSON object, so a directive
 * line stays a sequence of whitespace-free words like the older markers:
 * `HARNESS_STUB_TOOL name=question args=<base64url>`. The probe can therefore
 * drive a real tool that asks for permission (or a real `peers` watch report)
 * without the stub knowing anything about the probe's intent.
 */
export const STUB_TOOL_DIRECTIVE = "HARNESS_STUB_TOOL"

/** The text a released hold answers with. */
export const STUB_HELD_TEXT = "HARNESS_STUB_HELD"

/** The fixed text after a correction turn's progress report. */
export const STUB_CORRECTION_TEXT = "HARNESS_STUB_CORRECTION_DONE"

/** Marker inside the correction turn's progress summary, so the next round is final. */
export const STUB_CORRECTION_PROGRESS = "HARNESS_STUB_CORRECTION_PROGRESS"

/** The answer the peer's reply carries; the asker's result must show it. */
export const STUB_ANSWER_TEXT = "HARNESS_OFFLINE_ANSWER_OK"

/** The answer the stub gives once the tool result has come back. */
export const STUB_SENT_TEXT = "HARNESS_STUB_SENT"

/** The answer the stub gives to any turn it was not scripted for. */
export const STUB_IDLE_TEXT = "HARNESS_STUB_IDLE"

export interface StubHandle {
  port: number
  url: string
  /** Every request path the stub was asked for, in order; the tests assert on it. */
  requests: readonly string[]
  /** Responses currently parked by a hold; zero when none is in flight. */
  held(): number
  /** Resolves once at least one response is held, or rejects after `timeoutMs`. */
  waitForHeld(timeoutMs?: number): Promise<number>
  /** Release every response parked right now; idempotent and never a no-op error. */
  release(): number
  /** Make correction-prompt receipt responses hold before they are answered. */
  setHoldCorrections(enabled: boolean): void
  stop(): Promise<void>
}

/** One parked response, resolved by an explicit release or by `stop()`. */
interface Hold {
  readonly release: () => void
}

export async function startStubModel(): Promise<StubHandle> {
  const hostname = "127.0.0.1"
  const requests: string[] = []
  const holds = new Set<Hold>()
  let holdCorrections = false
  let closed = false
  const releaseAll = (): number => {
    const released = holds.size
    for (const hold of [...holds]) hold.release()
    holds.clear()
    return released
  }

  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`)
    handle(request, response, {
      plan: (body) => planReply(body, { holdCorrections }),
      release: releaseAll,
      setHoldCorrections: (enabled) => {
        holdCorrections = enabled
      },
      hold: () => {
        let done!: () => void
        const promise = new Promise<void>((resolve) => {
          done = resolve
        })
        const hold: Hold = {
          release: () => {
            holds.delete(hold)
            done()
          },
        }
        holds.add(hold)
        if (closed) hold.release()
        return {
          promise,
          cancel: () => {
            holds.delete(hold)
          },
        }
      },
    }).catch((error: unknown) => {
      // A stub that cannot answer is a failed turn, not a hang: drop the
      // connection so the host reports the turn as an error.
      response.destroy(error instanceof Error ? error : undefined)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, hostname, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  return {
    port: address.port,
    url: `http://${hostname}:${address.port}`,
    requests,
    held: () => holds.size,
    async waitForHeld(timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        if (holds.size > 0) return holds.size
        if (Date.now() >= deadline) throw new Error(`no held response appeared within ${timeoutMs} ms`)
        await sleep(20)
      }
    },
    release: releaseAll,
    setHoldCorrections(enabled) {
      holdCorrections = enabled
    },
    async stop() {
      closed = true
      releaseAll()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        // The host may be holding an idle keep-alive connection; closing the
        // listener alone would leave the port bound until it goes away.
        server.closeAllConnections()
      })
    },
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

interface StubRuntime {
  plan(body: ChatRequest): Reply
  /** Park the current response until an explicit release; `stop()` releases it too. */
  hold(): { readonly promise: Promise<void>; readonly cancel: () => void }
  release(): number
  setHoldCorrections(enabled: boolean): void
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: StubRuntime,
): Promise<void> {
  const path = request.url ?? ""
  if (request.method === "POST" && path.endsWith("/release")) {
    const released = runtime.release()
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ released }))
    return
  }

  if (request.method === "POST" && path.endsWith("/control")) {
    let control: Record<string, unknown>
    try {
      const parsed = JSON.parse(await readBody(request)) as unknown
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object")
      control = parsed as Record<string, unknown>
    } catch (error) {
      response.writeHead(400, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: `unreadable control body: ${String(error)}` } }))
      return
    }
    if (typeof control["holdCorrections"] === "boolean") {
      runtime.setHoldCorrections(control["holdCorrections"])
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ holdCorrections: control["holdCorrections"] === true }))
    return
  }

  if (request.method !== "POST" || !path.endsWith("/chat/completions")) {
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: "the stub only answers POST */chat/completions" } }))
    return
  }

  let body: ChatRequest
  try {
    body = JSON.parse(await readBody(request)) as ChatRequest
  } catch (error) {
    response.writeHead(400, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: `unreadable request body: ${String(error)}` } }))
    return
  }

  let reply = runtime.plan(body)
  if (reply.kind === "hold") {
    const parked = runtime.hold()
    try {
      await parked.promise
    } finally {
      parked.cancel()
    }
    reply = reply.reply
  }
  if (response.destroyed || response.writableEnded) return
  const plain = reply as PlainReply

  if (body.stream === true) {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    response.end(streamedReply(plain, body.model ?? "harness-stub"))
    return
  }

  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify(jsonReply(plain, body.model ?? "harness-stub")))
}

type PlainReply =
  | { kind: "text"; text: string }
  | { kind: "tool-call"; name: string; arguments: string }

type Reply = PlainReply | { kind: "hold"; reply: PlainReply }

interface ChatRequest {
  model?: string
  stream?: boolean
  messages?: ReadonlyArray<ChatMessage>
}

interface ChatMessage {
  role?: string
  content?: unknown
}

/** Extra, probe-controlled script choices. They never change an existing directive. */
export interface PlanOptions {
  /** Hold a correction prompt's receipt response until the probe releases it. */
  readonly holdCorrections?: boolean
}

/**
 * The script. Deterministic by construction: it reads the directive from the
 * messages and whether a tool result is already in the conversation, and
 * nothing else.
 */
export function planReply(body: ChatRequest, options: PlanOptions = {}): Reply {
  const messages = body.messages ?? []
  const lastUser = lastIndexOf(messages, (message) => message.role === "user")
  const lastUserText = lastUser < messages.length ? contentOf(messages[lastUser]!) : ""
  // The tool result for the last user turn is what makes the next call final,
  // so the stub answers one tool call per turn and cannot loop on itself.
  const afterLastUser = messages.slice(lastUser)
  const toolResults = afterLastUser.filter((message) => message.role === "tool")
  const calledInTurn = toolResults.length > 0

  // A hold is an explicit probe instruction written into the prompt. The
  // response is parked, not ended: the host turn is genuinely in flight.
  if (lastUserText.includes(STUB_HOLD_DIRECTIVE)) {
    if (!calledInTurn) return { kind: "hold", reply: { kind: "text", text: STUB_HELD_TEXT } }
    return { kind: "text", text: STUB_SENT_TEXT }
  }

  // A tool directive names a host tool and carries its arguments as base64url
  // JSON. It is how the probe drives a real `question`/`shell` permission or a
  // real `peers` watch report without teaching the stub a probe-specific name.
  const tool = toolDirectiveOf(lastUserText)
  if (tool !== undefined) {
    if (!calledInTurn) return { kind: "tool-call", name: tool.name, arguments: tool.arguments }
    return { kind: "text", text: STUB_SENT_TEXT }
  }

  // A correction prompt is generated by the watchdog, not the harness. Its own
  // concrete receipt JSON is the only input to the scripted receipt; the next
  // round reports a real progress result after a genuine continue permit.
  const correction = correctionPromptOf(lastUserText)
  if (correction !== undefined) {
    const reply = correctionReply(correction, toolResults.map(contentOf))
    if (
      options.holdCorrections === true &&
      reply.kind === "tool-call" &&
      isReceiptArguments(reply.arguments)
    ) {
      return { kind: "hold", reply }
    }
    return reply
  }

  const directive = afterLastUser.map(directiveOf).find((value) => value !== undefined)
  if (directive !== undefined && !calledInTurn) return toolCallFor(directive)
  if (directive !== undefined) return { kind: "text", text: STUB_SENT_TEXT }
  return { kind: "text", text: STUB_IDLE_TEXT }
}

interface ToolDirective {
  readonly name: string
  readonly arguments: string
}

/** `HARNESS_STUB_TOOL name=<tool> args=<base64url JSON>`; invalid forms are idle. */
function toolDirectiveOf(text: string): ToolDirective | undefined {
  const start = text.indexOf(STUB_TOOL_DIRECTIVE)
  if (start === -1) return undefined
  const rest = text.slice(start + STUB_TOOL_DIRECTIVE.length)
  const name = /(?:^|\s)name=(\S+)/.exec(rest)?.[1]
  const encoded = /(?:^|\s)args=(\S+)/.exec(rest)?.[1]
  if (name === undefined || encoded === undefined) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    return { name, arguments: JSON.stringify(parsed) }
  } catch {
    return undefined
  }
}

interface CorrectionPrompt {
  readonly taskID: string
  readonly attemptID: string
  readonly correlation: string
  readonly stateVersion: number
}

/** The correction prompt's own concrete receipt call, or undefined for any other turn. */
function correctionPromptOf(text: string): CorrectionPrompt | undefined {
  if (!text.includes("[session-peers correction]")) return undefined
  const parsed = /peers\((\{.*\})\)/.exec(text)?.[1]
  if (parsed === undefined) return undefined
  try {
    const call = JSON.parse(parsed) as { watch?: { taskID?: unknown; attemptID?: unknown; correlation?: unknown } }
    const version = Number(/task state version after reservation: (\d+)/.exec(text)?.[1])
    if (
      typeof call.watch?.taskID !== "string" ||
      typeof call.watch.attemptID !== "string" ||
      typeof call.watch.correlation !== "string" ||
      !Number.isSafeInteger(version)
    ) {
      return undefined
    }
    return {
      taskID: call.watch.taskID,
      attemptID: call.watch.attemptID,
      correlation: call.watch.correlation,
      stateVersion: version,
    }
  } catch {
    return undefined
  }
}

function correctionReply(correction: CorrectionPrompt, toolTexts: readonly string[]): Reply {
  const toolText = toolTexts.join("\n")
  if (toolTexts.length === 0) {
    return {
      kind: "tool-call",
      name: "peers",
      arguments: JSON.stringify({
        action: "watch",
        watch: {
          operation: "receipt",
          taskID: correction.taskID,
          attemptID: correction.attemptID,
          correlation: correction.correlation,
        },
      }),
    }
  }
  if (toolTexts.length >= 2) return { kind: "text", text: STUB_CORRECTION_TEXT }
  if (toolText.includes("One continue permit")) {
    return {
      kind: "tool-call",
      name: "peers",
      arguments: JSON.stringify({
        action: "watch",
        watch: {
          operation: "report",
          taskID: correction.taskID,
          expectedVersion: correction.stateVersion,
          reportId: `harness-stub-progress-${correction.attemptID}`,
          kind: "progress",
          evidence: {
            summary: `${STUB_CORRECTION_PROGRESS}: the target completed the smallest next step`,
            reference: `harness-stub-result-${correction.attemptID}`,
          },
        },
      }),
    }
  }
  return { kind: "text", text: STUB_CORRECTION_TEXT }
}

function isReceiptArguments(argumentsText: string): boolean {
  try {
    const parsed = JSON.parse(argumentsText) as { watch?: { operation?: unknown } }
    return parsed.watch?.operation === "receipt"
  } catch {
    return false
  }
}

function toolCallFor(directive: Directive): Reply {
  switch (directive.kind) {
    case "list":
      return { kind: "tool-call", name: "peers", arguments: JSON.stringify({ action: "list" }) }
    case "send":
      return {
        kind: "tool-call",
        name: "peers",
        arguments: JSON.stringify({ action: "send", to: directive.to, message: directive.message }),
      }
    case "ask":
      return {
        kind: "tool-call",
        name: "peers",
        arguments: JSON.stringify({ action: "ask", to: directive.to, message: directive.message }),
      }
    case "reply":
      // No `to` and no `replyTo`: the peer holds one question, and answering it
      // is what the delivered message asked for.
      return {
        kind: "tool-call",
        name: "peers",
        arguments: JSON.stringify({ action: "reply", message: STUB_ANSWER_TEXT }),
      }
  }
}

/** The prompt that makes A's turn call `peers({ action: "send" })`. */
export function sendPrompt(to: string, message: string): string {
  return `${STUB_SEND_DIRECTIVE} to=${to} message=${message}`
}

/** The prompt that makes the asker's turn call `peers({ action: "ask" })`. */
export function askPrompt(to: string, message: string): string {
  return `${STUB_ASK_DIRECTIVE} to=${to} message=${message}`
}

/** The prompt that makes a session's turn call `peers({ action: "list" })`. */
export const LIST_PROMPT = STUB_LIST_DIRECTIVE

function lastIndexOf<T>(items: readonly T[], match: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (match(items[index]!)) return index
  }
  return items.length
}

/**
 * The directive the harness wrote into this message, if it is there.
 *
 * The markers are read in a fixed order because one directive can nest inside
 * another: an ask whose message is the reply directive carries both, and the
 * asker's turn must produce the ask. The `to` and `message` that follow a
 * marker are read as single whitespace-free words: the harness chooses the
 * titles and the token, so it can keep the directive line that simple.
 */
function directiveOf(message: ChatMessage): Directive | undefined {
  if (message.role !== "user") return undefined
  const text = contentOf(message)
  if (text.includes(STUB_LIST_DIRECTIVE)) return { kind: "list" }

  const asked = addressed(text, STUB_ASK_DIRECTIVE)
  if (asked !== undefined) return { kind: "ask", ...asked }
  if (text.includes(STUB_REPLY_DIRECTIVE)) return { kind: "reply" }

  const sent = addressed(text, STUB_SEND_DIRECTIVE)
  return sent === undefined ? undefined : { kind: "send", ...sent }
}

/** The `to` and `message` written after a marker, if both are there. */
function addressed(text: string, marker: string): { to: string; message: string } | undefined {
  const start = text.indexOf(marker)
  if (start === -1) return undefined

  const rest = text.slice(start + marker.length)
  const to = /(?:^|\s)to=(\S+)/.exec(rest)?.[1]
  const message = /(?:^|\s)message=(\S+)/.exec(rest)?.[1]
  return to === undefined || message === undefined ? undefined : { to, message }
}

type Directive =
  | { kind: "list" }
  | { kind: "send"; to: string; message: string }
  | { kind: "ask"; to: string; message: string }
  | { kind: "reply" }

function contentOf(message: ChatMessage): string {
  return typeof message.content === "string" ? message.content : contentText(message.content)
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => (typeof part === "object" && part !== null ? (part as { text?: unknown }).text : undefined))
    .filter((text): text is string => typeof text === "string")
    .join("")
}

function jsonReply(reply: PlainReply, model: string): unknown {
  return {
    id: "chatcmpl-harness-stub",
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message: messageOf(reply), finish_reason: finishOf(reply) }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

function messageOf(reply: PlainReply): unknown {
  if (reply.kind === "text") return { role: "assistant", content: reply.text }
  return {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "call_harness_stub_1", type: "function", function: { name: reply.name, arguments: reply.arguments } },
    ],
  }
}

function finishOf(reply: PlainReply): string {
  return reply.kind === "text" ? "stop" : "tool_calls"
}

/** The same answer as an SSE stream, which is how a chat client asks by default. */
function streamedReply(reply: PlainReply, model: string): string {
  const chunk = (delta: unknown, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: "chatcmpl-harness-stub",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`

  const frames = [chunk({ role: "assistant", content: reply.kind === "text" ? "" : null }, null)]
  if (reply.kind === "text") {
    frames.push(chunk({ content: reply.text }, null))
  } else {
    frames.push(
      chunk(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_harness_stub_1",
              type: "function",
              function: { name: reply.name, arguments: "" },
            },
          ],
        },
        null,
      ),
    )
    frames.push(chunk({ tool_calls: [{ index: 0, function: { arguments: reply.arguments } }] }, null))
  }
  frames.push(chunk({}, finishOf(reply)))
  frames.push("data: [DONE]\n\n")
  return frames.join("")
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}
