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
  type RecoverySourceGrantView,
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
  readonly sourceColumns: readonly TableCell[]
  readonly sourceRows: readonly (readonly TableCell[])[]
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

export const RECOVERY_SOURCE_GRANT_COLUMNS: readonly TableCell[] = [
  cell("Grant ID", "muted"),
  cell("Version", "muted"),
  cell("Target Session", "muted"),
  cell("Mode", "muted"),
]

export const ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING =
  "WARNING: target waits and host inbox state were not checked for this alert transfer-only review and are not proven clear; this review does not establish that no target wait is pending or that the inbox is clear."

export function watchRecoveryContent(input: WatchRecoveryInput): WatchRecoveryContent {
  switch (input.state.kind) {
    case "loading":
      return {
        title: "Session watch — recovery",
        contextLines: ["reading the recovery view…"],
        columns: [],
        rows: [],
        sourceColumns: [],
        sourceRows: [],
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
        sourceColumns: [],
        sourceRows: [],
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
      sourceColumns: [],
      sourceRows: [],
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
      sourceColumns: [],
      sourceRows: [],
      notes,
      noteTone: "muted",
      missingEvidence: payload.missingEvidence,
      unavailable: payload.missingEvidence !== null,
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
      ? review.mode === "alert"
        ? "transfer-only (blocked: no trusted wait-ownership proof; watch state unchanged)"
        : review.resultingWatchState === "active"
          ? "transfer-only (watch remains active for supervision; 3 cumulative attempts preserved)"
          : "transfer-only (watch remains paused; 3 cumulative attempts preserved)"
      : "resume-monitoring (unsupported in this build: missing observation baseline)"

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
    contextLines.push(
      `task: v${review.expectedTaskVersion}`,
      `goal: ${review.goal !== null ? review.goal : "(not available / hidden)"}`,
    )
  }

  const notes: string[] = []
  if (payload.missingEvidence !== null) {
    notes.push(`Missing evidence: ${payload.missingEvidence}`)
  }
  if (review.mode === "alert" && review.intent === "transfer-only") {
    notes.push(
      "Alert transfer-only is refused: this build cannot prove that no new pending wait exists. No owner, generation, task, grant or attempt budget was changed.",
    )
  }

  const transferBlocked = review.mode === "alert" && review.intent === "transfer-only"
  if (transferBlocked) {
    notes.push(
      "Resulting watch state: unchanged by this review. This build refuses alert transfer-only prepare and confirm; a previously prepared challenge is also not confirmable.",
    )
  } else if (review.resultingWatchState === "paused") {
    notes.push("Resulting watch state: paused. Watchdog responsibility transfers; business work remains in its current state.")
  } else if (review.resultingWatchState === "active") {
    notes.push("Resulting watch state: active. Watchdog supervision continues under the new owner; business work is not resumed.")
  }

  if (review.mode === "alert" && review.intent === "transfer-only") {
    notes.push(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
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
  let sourceColumns: readonly TableCell[] = []
  let sourceRows: readonly (readonly TableCell[])[] = []

  if (review.branch === "parent-cascade") {
    columns = RECOVERY_CASCADE_COLUMNS
    rows = review.children.map((child) => childRow(child))
    if (review.sourceGrants.length > 0) {
      sourceColumns = RECOVERY_SOURCE_GRANT_COLUMNS
      sourceRows = review.sourceGrants.map((grant) => sourceGrantRow(grant))
    }
    for (const child of review.children) {
      if (child.goal === null) {
        notes.push(
          `Child ${child.taskID} goal is not available / hidden (not provided or not authorized). No transcript was fetched.`,
        )
      }
    }
  }

  return {
    title: "Session watch — responsibility recovery",
    contextLines,
    columns,
    rows,
    sourceColumns,
    sourceRows,
    notes,
    noteTone: payload.missingEvidence !== null ? "error" : "muted",
    missingEvidence: payload.missingEvidence,
    unavailable: payload.missingEvidence !== null || !payload.ok,
  }
}

export function childRow(child: RecoveryCascadeChildView): readonly TableCell[] {
  const goalCell =
    child.goal === null
      ? cell("(not available / hidden)", "muted")
      : cell(child.goal, "base")

  const quiescence =
    child.stopClosedAt === null
      ? "no closure proof"
      : `closed ${formatWatchTime(child.stopClosedAt)}`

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

export function sourceGrantRow(grant: RecoverySourceGrantView): readonly TableCell[] {
  return [
    cell(grant.grantID, "base"),
    cell(`v${grant.version}`, "muted"),
    cell(foldSessionID(grant.targetSessionID), "base"),
    cell(grant.mode, "muted"),
  ]
}

