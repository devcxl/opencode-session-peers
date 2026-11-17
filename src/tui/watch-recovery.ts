/**
 * The read-only recovery pane and view models.
 *
 * It renders the controlled responsibility recovery status, explicit review
 * facts, missing facts/evidence, and child/source grant sets.
 *
 * An unauthorized child contributes only its identifiers, state and grant
 * metadata; its goal is rendered as "(unauthorized / hidden)", never guessed,
 * never an empty string, and never pulled from a transcript.
 */

import type { TableCell, Tone } from "./view.ts"
import { foldSessionID } from "./view.ts"
import { cell, formatWatchTime } from "./watch-format.ts"
import {
  type RecoveryCascadeChildView,
  type WatchRecoveryPayload,
  WATCH_RECOVERY_UNAVAILABLE_REASON,
} from "../watch/recovery-contract.ts"

export type RecoveryPaneState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "payload"; readonly payload: WatchRecoveryPayload }

export interface WatchRecoveryInput {
  readonly state: RecoveryPaneState
  readonly sessionID: string
}

export interface WatchRecoveryContent {
  readonly title: string
  readonly contextLines: readonly string[]
  readonly columns: readonly TableCell[]
  readonly rows: readonly (readonly TableCell[])[]
  readonly notes: readonly string[]
  readonly noteTone: Tone
  readonly missingEvidence: string | null
  readonly unavailable: boolean
}

export const RECOVERY_CASCADE_COLUMNS: readonly TableCell[] = [
  cell("Child", "muted"),
  cell("Goal", "muted"),
  cell("State", "muted"),
  cell("Version/Gen", "muted"),
  cell("Quiescence", "muted"),
  cell("Source Grant", "muted"),
  cell("Derived Grant", "muted"),
]

export function watchRecoveryContent(input: WatchRecoveryInput): WatchRecoveryContent {
  switch (input.state.kind) {
    case "loading":
      return {
        title: "Session watch — recovery",
        contextLines: ["reading the recovery view…"],
        columns: [],
        rows: [],
        notes: [],
        noteTone: "muted",
        missingEvidence: null,
        unavailable: false,
      }
    case "failed":
      return {
        title: "Session watch — recovery unavailable",
        contextLines: [],
        columns: [],
        rows: [],
        notes: [input.state.reason],
        noteTone: "error",
        missingEvidence: null,
        unavailable: true,
      }
    case "payload":
      return payloadContent(input.state.payload, input.sessionID)
  }
}

function payloadContent(payload: WatchRecoveryPayload, sessionID: string): WatchRecoveryContent {
  if (!payload.ok) {
    const notes: string[] = [
      `${payload.failure?.code ?? "unknown"}: ${payload.failure?.reason ?? "the recovery view failed"}`,
      "No prompt, model generation or interrupt was sent.",
    ]
    if (payload.missingEvidence !== null) {
      notes.push(`Missing evidence: ${payload.missingEvidence}`)
    }
    notes.push(WATCH_RECOVERY_UNAVAILABLE_REASON)
    return {
      title: "Session watch — recovery unavailable",
      contextLines: [],
      columns: [],
      rows: [],
      notes,
      noteTone: "error",
      missingEvidence: payload.missingEvidence,
      unavailable: true,
    }
  }

  const review = payload.review
  if (review === null) {
    const notes = [
      "No recovery review is active for this session or task.",
      "Opening this pane is a read. Opening or refreshing does not prompt, wake, generate or correct any session.",
    ]
    if (payload.missingEvidence !== null) {
      notes.push(`Missing evidence: ${payload.missingEvidence}`)
    }
    return {
      title: "Session watch — recovery",
      contextLines: [`session: ${foldSessionID(sessionID)}`],
      columns: [],
      rows: [],
      notes,
      noteTone: "muted",
      missingEvidence: payload.missingEvidence,
      unavailable: false,
    }
  }

  const branchTitle =
    review.branch === "ordinary"
      ? "ordinary transfer"
      : review.branch === "child-rebind"
        ? "delegated child rebind"
        : "parent cascade transfer"

  const intentText =
    review.intent === "transfer-only"
      ? "移交监护责任但保持暂停 (transfer-only)"
      : "恢复监护（当前缺基线不支持） (resume-monitoring)"

  const contextLines: string[] = [
    `branch: ${branchTitle}`,
    `intent: ${intentText}`,
    `target: ${foldSessionID(review.targetSessionID)}${review.targetSessionID === sessionID ? " (this session)" : ""}`,
    `mode: ${review.mode}${review.deployment ? ` · deployment: ${review.deployment}` : ""}`,
    `owner: ${review.oldOwnerActivation} (gen ${review.oldGeneration}) → ${review.newOwnerActivation} (${review.newOwnerDescription})`,
  ]

  if (review.branch === "child-rebind") {
    contextLines.push(
      `parent task: ${review.parentTaskID ?? "unknown"}${review.expectedParentVersion !== null ? ` (v${review.expectedParentVersion})` : ""}`,
      `child task: ${review.childTaskID ?? "unknown"} (v${review.expectedTaskVersion})`,
    )
  } else if (review.branch === "parent-cascade") {
    contextLines.push(
      `parent task: ${review.parentTaskID ?? "unknown"} (v${review.expectedTaskVersion})`,
      `children: ${review.children.length}`,
      `source grants: ${review.sourceGrants.length}`,
    )
  } else {
    contextLines.push(`task: v${review.expectedTaskVersion}`)
  }

  const notes: string[] = []
  if (payload.missingEvidence !== null) {
    notes.push(`Missing evidence: ${payload.missingEvidence}`)
  }

  if (review.intent === "resume-monitoring") {
    notes.push("Resume-monitoring requires a verified new observation baseline that this build does not have.")
  }

  if (review.mode === "limited-correction") {
    notes.push("Limited correction requires single-host-same-location verification and does not inherit old grants.")
  }

  notes.push(
    "Responsibility recovery preserves the exact task, target, 3 cumulative attempts and episode window.",
    "The old executor must be quiesced without unresolved attempts. No force, quota reset or model consent path exists.",
    "Opening this pane is a read. Opening or refreshing does not prompt, wake, generate or correct any session.",
  )

  let columns: readonly TableCell[] = []
  let rows: readonly (readonly TableCell[])[] = []

  if (review.branch === "parent-cascade") {
    columns = RECOVERY_CASCADE_COLUMNS
    rows = review.children.map((child) => childRow(child))
    for (const child of review.children) {
      if (child.goal === null) {
        notes.push(
          `Child ${child.taskID} goal is not readable (unauthorized or not provided). No transcript was fetched.`,
        )
      }
    }
  }

  return {
    title: "Session watch — responsibility recovery",
    contextLines,
    columns,
    rows,
    notes,
    noteTone: payload.missingEvidence !== null ? "error" : "muted",
    missingEvidence: payload.missingEvidence,
    unavailable: false,
  }
}

function childRow(child: RecoveryCascadeChildView): readonly TableCell[] {
  const goalCell =
    child.goal === null
      ? cell("(unauthorized / hidden)", "muted")
      : cell(child.goal, "base")

  const quiescence =
    child.stopClosedAt > 0
      ? `closed ${formatWatchTime(child.stopClosedAt)}`
      : "not closed"

  const derived =
    child.derivedGrantID !== null
      ? `${child.derivedGrantID} (${child.derivedGrantState ?? "unknown"})`
      : "none"

  return [
    cell(foldSessionID(child.targetSessionID), "base"),
    goalCell,
    cell(`${child.watchState}/${child.taskState}`, "muted"),
    cell(`v${child.version} g${child.generation}`, "muted"),
    cell(quiescence, "muted"),
    cell(`${child.sourceGrantID} v${child.sourceGrantVersion} (${child.sourceGrantState})`, "muted"),
    cell(derived, "muted"),
  ]
}
