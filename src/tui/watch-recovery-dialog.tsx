/** @jsxImportSource @opentui/solid */

/**
 * The controlled responsibility recovery dialog.
 *
 * It provides an inspection view of recovery status, missing facts/evidence,
 * explicit parameter configuration (branch, intent, mode), canonical terms
 * review, terminal-dimension-aware pagination, and a two-step challenge confirmation flow.
 *
 * Invariants:
 * - Challenge nonce is never held in signals or rendered to the terminal frame.
 * - goal === null is rendered as "(not available / hidden)", never guessed.
 * - Intent distinction between "transfer-only" and "resume-monitoring" is prominent.
 * - Resulting watch state (paused vs active) accurately reflects reality; never claims business resume.
 * - Version drift automatically invalidates active review and prepared challenges.
 * - Bounded 64-item collections for children and source grants support full page review.
 */

import { createEffect, createMemo, createSignal, type JSX } from "solid-js"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"

import type { TuiPalette } from "../host/tui.ts"
import type { WatchMode } from "../domain/watch.ts"
import { WATCH_CORRECTION_TERMS } from "../domain/watch.ts"
import type { RecoveryBranch } from "../watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS, type RecoveryIntent } from "../watch/recovery.ts"
import {
  WATCH_DELEGATED_RECOVERY_TERMS,
  WATCH_PARENT_CASCADE_TERMS,
} from "../watch/delegation-recovery.ts"
import { colourFor, tableStyle } from "./table.ts"
import { foldSessionID } from "./view.ts"
import {
  ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING,
  childRow,
  sourceGrantRow,
  watchRecoveryContent,
  type RecoveryPaneState,
  RECOVERY_CASCADE_COLUMNS,
  RECOVERY_SOURCE_GRANT_COLUMNS,
} from "./watch-recovery.ts"
import type { PreparedRecoveryChallengeSafeView } from "./watch-recovery-flow.ts"
import { formatWatchTime } from "./watch-format.ts"

export interface WatchRecoveryDialogProps {
  readonly state: () => RecoveryPaneState
  readonly sessionID: string
  readonly taskID: string | undefined
  readonly parentTaskID?: string | undefined
  readonly childTaskID?: string | undefined
  readonly taskVersion: number | undefined | (() => number | undefined)
  readonly parentVersion?: number | undefined | (() => number | undefined)
  readonly feedRevision?: () => number
  readonly initialBranch?: RecoveryBranch
  readonly initialMode?: WatchMode
  readonly initialIntent?: RecoveryIntent
  readonly palette: () => TuiPalette
  readonly onPrepare?: () => Promise<PreparedRecoveryChallengeSafeView | undefined>
  readonly onConfirm?: () => Promise<void>
  readonly onCancel?: () => void
  readonly onClose?: () => void
  readonly onBranchChange?: (branch: RecoveryBranch) => void
  readonly onModeChange?: (mode: WatchMode) => void
  readonly onIntentChange?: (intent: RecoveryIntent) => void
}

type RecoveryStage = "inspect" | "configure" | "review" | "confirm"

export function WatchRecoveryDialog(props: WatchRecoveryDialogProps): JSX.Element {
  const [stage, setStage] = createSignal<RecoveryStage>("inspect")
  const branch = () => props.initialBranch ?? "ordinary"
  const [mode, setMode] = createSignal<WatchMode>(props.initialMode ?? "alert")
  const [intent, setIntent] = createSignal<RecoveryIntent>(props.initialIntent ?? "transfer-only")
  const [preparedView, setPreparedView] = createSignal<PreparedRecoveryChallengeSafeView | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [tableTab, setTableTab] = createSignal<"children" | "sources">("children")
  const [childPage, setChildPage] = createSignal(0)
  const [sourcePage, setSourcePage] = createSignal(0)

  const dimensions = useTerminalDimensions()
  const pageSize = createMemo(() => {
    const h = dimensions().height
    return Math.max(3, Math.min(8, Math.floor((h - 22) / 3)))
  })

  const currentTaskVersion = (): number | undefined =>
    typeof props.taskVersion === "function" ? props.taskVersion() : props.taskVersion

  const currentParentVersion = (): number | undefined =>
    typeof props.parentVersion === "function" ? props.parentVersion() : props.parentVersion

  const colour = (tone: "base" | "muted" | "error") => colourFor(tone, props.palette())

  let observedTaskVersion = currentTaskVersion()
  let observedParentVersion = currentParentVersion()
  let observedRevision = props.feedRevision ? props.feedRevision() : 0

  // Feed revision, task or parent version changes invalidate active stage and cancel
  createEffect(() => {
    const tv = currentTaskVersion()
    const pv = currentParentVersion()
    const rev = props.feedRevision ? props.feedRevision() : 0
    const changed = tv !== observedTaskVersion || pv !== observedParentVersion || rev !== observedRevision
    observedTaskVersion = tv
    observedParentVersion = pv
    observedRevision = rev

    if (changed && stage() !== "inspect") {
      setStage("inspect")
      setPreparedView(undefined)
      props.onCancel?.()
    }
  })

  const content = createMemo(() => {
    return watchRecoveryContent({ state: props.state(), sessionID: props.sessionID })
  })

  const totalChildPages = createMemo(() => {
    const count = content().rows.length
    return Math.max(1, Math.ceil(count / pageSize()))
  })

  const totalSourcePages = createMemo(() => {
    const count = content().sourceRows.length
    return Math.max(1, Math.ceil(count / pageSize()))
  })

  const pagedChildRows = createMemo(() => {
    const rows = content().rows
    const size = pageSize()
    const start = childPage() * size
    return rows.slice(start, start + size)
  })

  const pagedSourceRows = createMemo(() => {
    const rows = content().sourceRows
    const size = pageSize()
    const start = sourcePage() * size
    return rows.slice(start, start + size)
  })

  const frozenChildren = createMemo(() => preparedView()?.children ?? [])
  const frozenSources = createMemo(() => preparedView()?.sourceGrants ?? [])

  const totalFrozenChildPages = createMemo(() =>
    Math.max(1, Math.ceil(frozenChildren().length / pageSize())),
  )
  const totalFrozenSourcePages = createMemo(() =>
    Math.max(1, Math.ceil(frozenSources().length / pageSize())),
  )

  const pagedFrozenChildRows = createMemo(() => {
    const rows = frozenChildren().map((c) => childRow(c))
    const size = pageSize()
    const start = childPage() * size
    return rows.slice(start, start + size)
  })

  const pagedFrozenSourceRows = createMemo(() => {
    const rows = frozenSources().map((g) => sourceGrantRow(g))
    const size = pageSize()
    const start = sourcePage() * size
    return rows.slice(start, start + size)
  })

  const canPrepare = createMemo(() => {
    const s = props.state()
    if (s.kind !== "payload") return false
    const p = s.payload
    if (!p.ok || p.failure !== null || p.missingEvidence !== null) return false
    const r = p.review
    if (r === null) return false
    if (r.branch !== branch()) return false
    if (r.mode !== mode()) return false
    if (r.intent !== intent()) return false
    if (branch() === "ordinary" && !props.taskID) return false
    if (branch() === "parent-cascade" && !props.parentTaskID && !props.taskID) return false
    if (branch() === "child-rebind" && (!props.parentTaskID || !props.childTaskID)) return false
    return true
  })

  const actPrepare = async (): Promise<void> => {
    if (!canPrepare() || props.onPrepare === undefined) return
    setBusy(true)
    const versionAtPrepare = currentTaskVersion()
    try {
      const prepared = await props.onPrepare()
      if (
        prepared !== undefined &&
        versionAtPrepare !== undefined &&
        currentTaskVersion() === versionAtPrepare
      ) {
        setPreparedView(prepared)
        setStage("confirm")
      } else {
        setStage("inspect")
        props.onCancel?.()
      }
    } finally {
      setBusy(false)
    }
  }

  const actConfirm = async (): Promise<void> => {
    if (props.onConfirm === undefined) return
    setBusy(true)
    try {
      await props.onConfirm()
    } finally {
      setBusy(false)
      setStage("inspect")
      setPreparedView(undefined)
    }
  }

  useKeyboard((key) => {
    if (busy()) return
    const currentStage = stage()

    if (currentStage === "inspect") {
      if (key.name === "escape" || key.name === "esc" || key.name === "q") {
        props.onClose?.()
        return
      }
      if (key.name === "c") {
        setStage("configure")
        return
      }
      if (key.name === "enter" || key.name === "return" || key.name === "r") {
        setStage("review")
        return
      }
      if (key.name === "tab") {
        if (content().sourceColumns.length > 0) {
          setTableTab((t) => (t === "children" ? "sources" : "children"))
        }
        return
      }
      if (key.name === "left" || key.name === "pageup" || key.name === "h") {
        setChildPage((p) => Math.max(0, p - 1))
        setSourcePage((p) => Math.max(0, p - 1))
        return
      }
      if (key.name === "right" || key.name === "pagedown" || key.name === "l") {
        setChildPage((p) => Math.min(totalChildPages() - 1, p + 1))
        setSourcePage((p) => Math.min(totalSourcePages() - 1, p + 1))
        return
      }
      return
    }

    if (currentStage === "configure") {
      if (key.name === "escape") {
        setStage("inspect")
        return
      }
      if (key.name === "b") {
        return
      }
      if (key.name === "tab" || key.name === "m") {
        const nextMode: WatchMode = mode() === "alert" ? "limited-correction" : "alert"
        setMode(nextMode)
        props.onModeChange?.(nextMode)
        return
      }
      if (key.name === "i" || key.name === "space") {
        const nextIntent: RecoveryIntent =
          intent() === "transfer-only" ? "resume-monitoring" : "transfer-only"
        setIntent(nextIntent)
        props.onIntentChange?.(nextIntent)
        return
      }
      if (key.name === "enter" || key.name === "return") {
        setStage("review")
        return
      }
      return
    }

    if (currentStage === "review") {
      if (key.name === "y") {
        void actPrepare()
        return
      }
      if (key.name === "e") {
        setStage("configure")
        return
      }
      if (key.name === "n" || key.name === "escape") {
        setStage("inspect")
        props.onCancel?.()
        return
      }
      if (key.name === "tab") {
        if (content().sourceColumns.length > 0) {
          setTableTab((t) => (t === "children" ? "sources" : "children"))
        }
        return
      }
      if (key.name === "left" || key.name === "pageup" || key.name === "h") {
        if (tableTab() === "children") {
          setChildPage((p) => Math.max(0, p - 1))
        } else {
          setSourcePage((p) => Math.max(0, p - 1))
        }
        return
      }
      if (key.name === "right" || key.name === "pagedown" || key.name === "l") {
        if (tableTab() === "children") {
          setChildPage((p) => Math.min(totalChildPages() - 1, p + 1))
        } else {
          setSourcePage((p) => Math.min(totalSourcePages() - 1, p + 1))
        }
        return
      }
      return
    }

    if (currentStage === "confirm") {
      if (key.name === "y") {
        void actConfirm()
        return
      }
      if (key.name === "n" || key.name === "escape") {
        setStage("inspect")
        setPreparedView(undefined)
        props.onCancel?.()
        return
      }
      if (key.name === "tab") {
        setTableTab((t) => (t === "children" ? "sources" : "children"))
        return
      }
      if (key.name === "left" || key.name === "pageup" || key.name === "h") {
        if (tableTab() === "children") {
          setChildPage((p) => Math.max(0, p - 1))
        } else {
          setSourcePage((p) => Math.max(0, p - 1))
        }
        return
      }
      if (key.name === "right" || key.name === "pagedown" || key.name === "l") {
        if (tableTab() === "children") {
          setChildPage((p) => Math.min(totalFrozenChildPages() - 1, p + 1))
        } else {
          setSourcePage((p) => Math.min(totalFrozenSourcePages() - 1, p + 1))
        }
        return
      }
      return
    }
  })

  const reviewTerms = createMemo(() => {
    switch (branch()) {
      case "child-rebind":
        return WATCH_DELEGATED_RECOVERY_TERMS
      case "parent-cascade":
        return WATCH_PARENT_CASCADE_TERMS
      case "ordinary":
      default:
        return WATCH_RECOVERY_TERMS
    }
  })

  const reviewLines = createMemo(() => {
    const s = props.state()
    const rev = s.kind === "payload" ? s.payload.review : null
    const actualTarget = rev?.targetSessionID ?? props.sessionID
    const lines: string[] = []
    if (mode() === "alert" && intent() === "transfer-only") {
      lines.push(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
      lines.push("")
    }
    lines.push(`Branch: ${branch()}`)
    lines.push(`Caller session: ${foldSessionID(props.sessionID)} (this session)`)
    lines.push(`Target session: ${foldSessionID(actualTarget)}`)
    if (branch() === "child-rebind") {
      lines.push(`Parent task: ${rev?.parentTaskID ?? props.parentTaskID ?? "unknown"}`)
      lines.push(`Child task (main): ${rev?.childTaskID ?? props.childTaskID ?? "unknown"}`)
    } else if (branch() === "parent-cascade") {
      lines.push(`Parent task (main): ${rev?.parentTaskID ?? props.parentTaskID ?? props.taskID ?? "unknown"}`)
    } else {
      lines.push(`Task ID (main): ${props.taskID ?? (rev?.targetSessionID ? props.taskID : "unknown") ?? "unknown"}`)
    }
    const freshGoal =
      rev?.goal !== null && rev?.goal !== undefined ? rev.goal : "(not available / hidden)"
    lines.push(`Goal: ${freshGoal}`)
    lines.push(
      intent() === "transfer-only"
        ? mode() === "alert"
          ? "Intent: transfer-only (blocked in this build: no trusted wait-ownership proof)"
          : "Intent: transfer-only (preserves current watch state and 3 cumulative attempts budget)"
        : "Intent: resume-monitoring (unsupported in this build: missing observation baseline)",
    )
    lines.push(`Mode: ${mode()}`)
    lines.push("")
    lines.push(reviewTerms())
    if (mode() === "limited-correction") {
      lines.push("")
      lines.push(WATCH_CORRECTION_TERMS)
      lines.push("")
      lines.push(
        "Single-host declaration is not proof of uniqueness; finite correction does not inherit old grants.",
      )
    }
    if (intent() === "resume-monitoring") {
      lines.push("")
      lines.push(
        "WARNING: Resume-monitoring is unsupported in this build; prepare will be refused by the service.",
      )
    }
    if (mode() === "alert" && intent() === "transfer-only") {
      lines.push("")
      lines.push(
        "BLOCKED: Alert transfer-only cannot prove that no new pending wait exists. Prepare and confirm are refused; the watch state is unchanged.",
      )
    }
    lines.push("")
    lines.push(
      "Responsibility transfer keeps the same task and 3 cumulative attempts. No force, budget reset or model consent path exists.",
    )
    return lines
  })

  const confirmLines = createMemo(() => {
    const prep = preparedView()
    if (prep === undefined) return ["Challenge prepared."]
    const isSmall = dimensions().height <= 38
    const lines: string[] = []
    if (prep.mode === "alert" && prep.intent === "transfer-only") {
      lines.push(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
      lines.push("")
    }
    lines.push(
      `Challenge prepared for task: ${prep.taskID} (${foldSessionID(prep.targetSessionID)})`,
      `Branch: ${prep.branch} · Mode: ${prep.mode} · Intent: ${prep.intent}`,
      `Owner transfer: ${prep.oldOwnerActivation} (gen ${prep.oldGeneration}) → ${prep.newOwnerActivation}`,
      prep.mode === "alert" && prep.intent === "transfer-only"
        ? "State: unchanged (this prepared challenge cannot be confirmed in this build)"
        : prep.resultingWatchState === "active"
          ? "State: active (supervision continues; business work not resumed)"
          : "State: paused (watch remains paused; business work not resumed)",
    )
    if (prep.mode === "alert" && prep.intent === "transfer-only") {
      lines.push(
        "BLOCKED: this prepared challenge cannot be confirmed in this build; confirm will be refused without consuming the challenge.",
      )
    }
    if (prep.branch === "parent-cascade") {
      lines.push(`Cascade children: ${prep.childrenCount} · Source grants: ${prep.sourceGrantsCount}`)
    }
    if (prep.branch === "child-rebind" && prep.expectedParentVersion !== null) {
      lines.push(`Expected parent version: v${prep.expectedParentVersion}`)
    }
    if (!isSmall) {
      lines.push(`Review Summary: ${prep.reviewSummary}`)
    }
    lines.push(
      `Terms Digest: ${prep.termsDigest} · Expires: ${formatWatchTime(prep.expiresAt)}`,
    )
    if (!isSmall) {
      lines.push(
        "Notice: Transfer of watchdog responsibility only; does not resume business work or reset attempts.",
      )
    }
    return lines
  })

  return (
    <box flexDirection="column" paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2}>
      <text fg={colour("base")}>
        <b>
          {stage() === "configure"
            ? "Session watch — configure recovery parameters"
            : stage() === "review"
              ? "Session watch — recovery review"
              : stage() === "confirm"
                ? "Session watch — recovery confirmation"
                : content().title}
        </b>
      </text>

      {stage() === "inspect" && (
        <>
          <text fg={colour("muted")}>{content().contextLines.join("\n")}</text>
          {content().columns.length > 0 && tableTab() === "children" && (
            <>
              <text fg={colour("muted")}>
                Cascade Children (Page {childPage() + 1} of {totalChildPages()}, total {content().rows.length}):
              </text>
              <text_table
                style={tableStyle(content().columns, pagedChildRows(), props.palette())}
              />
            </>
          )}
          {content().sourceColumns.length > 0 && (tableTab() === "sources" || content().columns.length === 0) && (
            <>
              <text fg={colour("muted")}>
                Source Grants (Page {sourcePage() + 1} of {totalSourcePages()}, total {content().sourceRows.length}):
              </text>
              <text_table
                style={tableStyle(content().sourceColumns, pagedSourceRows(), props.palette())}
              />
            </>
          )}
          <text fg={colour("muted")}>
            {busy()
              ? "Working…"
              : `c: configure · enter/r: review · ${content().sourceColumns.length > 0 ? "tab: toggle tables · " : ""}←/→: page tables · esc: close`}
          </text>
          <text fg={colour(content().noteTone)}>{content().notes.join("\n")}</text>
        </>
      )}

      {stage() === "configure" && (
        <>
          <text fg={colour("base")}>
            Target identifiers:{" "}
            {branch() === "ordinary"
              ? `Task ID: ${props.taskID ?? "unknown"}`
              : branch() === "parent-cascade"
                ? `Parent Task ID: ${props.parentTaskID ?? props.taskID ?? "unknown"}`
                : `Parent Task ID: ${props.parentTaskID ?? "unknown"} · Child Task ID: ${props.childTaskID ?? "unknown"}`}
          </text>
          <text fg={colour("base")}>
            Selected branch: <b>{branch()}</b>
          </text>
          <text fg={colour("muted")}>
            Branch is locked to current targets. To switch branch, close and use slash command: /peers-watch recovery &lt;ordinary | cascade | child-rebind&gt;
          </text>
          <text fg={colour("base")}>
            Selected mode: <b>{mode()}</b> (press tab/m to toggle: alert / limited-correction)
          </text>
          {mode() === "limited-correction" && (
            <text fg={colour("error")}>
              Notice: Limited-correction requires verified single-host runtime; otherwise disabled.
            </text>
          )}
          <text fg={colour("base")}>
            Selected intent:{" "}
            <b>
              {intent() === "transfer-only"
                ? mode() === "alert"
                  ? "transfer-only (blocked in this build: no trusted wait-ownership proof)"
                  : "transfer-only (preserves current watch state and attempt budget)"
                : "resume-monitoring (unsupported in this build: missing observation baseline)"}
            </b>{" "}
            (press i/space to toggle)
          </text>
          {intent() === "resume-monitoring" && (
            <text fg={colour("error")}>
              Notice: Resume-monitoring requires verified observation baseline; this build does not support it.
            </text>
          )}
          {mode() === "alert" && intent() === "transfer-only" && (
            <text fg={colour("error")}>
              Notice: Alert transfer-only is blocked because this build has no trusted wait-ownership proof. Prepare and confirm are refused; review is read-only.
            </text>
          )}
          <text fg={colour("muted")}>
            {busy() ? "Working…" : "enter: review terms · escape: cancel"}
          </text>
        </>
      )}

      {stage() === "review" && (
        <>
          <text fg={colour("base")}>{reviewLines().join("\n")}</text>
          {content().columns.length > 0 && tableTab() === "children" && (
            <>
              <text fg={colour("muted")}>
                Cascade Children (Page {childPage() + 1} of {totalChildPages()}, total {content().rows.length}):
              </text>
              <text_table
                style={tableStyle(content().columns, pagedChildRows(), props.palette())}
              />
            </>
          )}
          {content().sourceColumns.length > 0 && (tableTab() === "sources" || content().columns.length === 0) && (
            <>
              <text fg={colour("muted")}>
                Source Grants (Page {sourcePage() + 1} of {totalSourcePages()}, total {content().sourceRows.length}):
              </text>
              <text_table
                style={tableStyle(content().sourceColumns, pagedSourceRows(), props.palette())}
              />
            </>
          )}
          {!canPrepare() ? (
            <text fg={colour("error")}>
              Prepare is unavailable: {content().missingEvidence ?? "missing required quiescence proof or evidence"}. View is read-only. Press escape or e to return.
            </text>
          ) : (
            <text fg={colour("base")}>
              {busy()
                ? "Working…"
                : `y: declare + prepare challenge · e: reconfigure · ${content().sourceColumns.length > 0 ? "tab: toggle tables · " : ""}←/→: page tables · n: cancel`}
            </text>
          )}
        </>
      )}

      {stage() === "confirm" && (
        <>
          <text fg={colour("base")}>{confirmLines().join("\n")}</text>
          {frozenChildren().length > 0 && tableTab() === "children" && (
            <>
              <text fg={colour("muted")}>
                Frozen Prepared Children (Page {childPage() + 1} of {totalFrozenChildPages()}, total {frozenChildren().length}):
              </text>
              <text_table
                style={tableStyle(RECOVERY_CASCADE_COLUMNS, pagedFrozenChildRows(), props.palette())}
              />
            </>
          )}
          {frozenSources().length > 0 && (tableTab() === "sources" || frozenChildren().length === 0) && (
            <>
              <text fg={colour("muted")}>
                Frozen Prepared Source Grants (Page {sourcePage() + 1} of {totalFrozenSourcePages()}, total {frozenSources().length}):
              </text>
              <text_table
                style={tableStyle(RECOVERY_SOURCE_GRANT_COLUMNS, pagedFrozenSourceRows(), props.palette())}
              />
            </>
          )}
          <text fg={colour("base")}>
            {busy()
              ? "Working…"
              : `y: confirm transfer · n: cancel${frozenChildren().length > 0 || frozenSources().length > 0 ? " · tab: toggle tables · ←/→: page table" : ""}`}
          </text>
        </>
      )}
    </box>
  )
}
