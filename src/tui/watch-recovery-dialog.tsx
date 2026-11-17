/** @jsxImportSource @opentui/solid */

/**
 * The controlled responsibility recovery dialog.
 *
 * It provides an inspection view of recovery status, missing facts/evidence,
 * explicit parameter configuration (branch, intent, mode), canonical terms
 * review, and a two-step challenge confirmation flow.
 *
 * Invariants:
 * - Challenge nonce is never held in signals or rendered to the terminal frame.
 * - goal === null is rendered as "(unauthorized / hidden)", never guessed.
 * - Intent distinction between "移交监护责任但保持暂停" and "恢复监护（当前缺基线不支持）"
 *   is prominently displayed.
 * - Version drift automatically invalidates review and prepared challenges.
 */

import { createEffect, createMemo, createSignal, type JSX } from "solid-js"
import { useKeyboard } from "@opentui/solid"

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
import {
  watchRecoveryContent,
  type RecoveryPaneState,
} from "./watch-recovery.ts"
import type { PreparedRecoveryChallengeSafeView } from "./watch-recovery-flow.ts"
import { formatWatchTime } from "./watch-format.ts"

export interface WatchRecoveryDialogProps {
  readonly state: () => RecoveryPaneState
  readonly sessionID: string
  readonly taskID: string | undefined
  readonly taskVersion: number | undefined | (() => number | undefined)
  readonly parentTaskID?: string | undefined
  readonly parentVersion?: number | undefined | (() => number | undefined)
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
  const [branch, setBranch] = createSignal<RecoveryBranch>(props.initialBranch ?? "ordinary")
  const [mode, setMode] = createSignal<WatchMode>(props.initialMode ?? "alert")
  const [intent, setIntent] = createSignal<RecoveryIntent>(props.initialIntent ?? "transfer-only")
  const [preparedView, setPreparedView] = createSignal<PreparedRecoveryChallengeSafeView | undefined>()
  const [busy, setBusy] = createSignal(false)

  const currentTaskVersion = (): number | undefined =>
    typeof props.taskVersion === "function" ? props.taskVersion() : props.taskVersion

  const currentParentVersion = (): number | undefined =>
    typeof props.parentVersion === "function" ? props.parentVersion() : props.parentVersion

  const colour = (tone: "base" | "muted" | "error") => colourFor(tone, props.palette())

  let observedTaskVersion = currentTaskVersion()
  let observedParentVersion = currentParentVersion()

  // Version drift: if task or parent version changes, invalidate active stage and cancel
  createEffect(() => {
    const tv = currentTaskVersion()
    const pv = currentParentVersion()
    const changed = tv !== observedTaskVersion || pv !== observedParentVersion
    observedTaskVersion = tv
    observedParentVersion = pv

    if (changed && stage() !== "inspect") {
      setStage("inspect")
      setPreparedView(undefined)
      props.onCancel?.()
    }
  })

  const actPrepare = async (): Promise<void> => {
    if (props.onPrepare === undefined) return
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
      return
    }

    if (currentStage === "configure") {
      if (key.name === "escape") {
        setStage("inspect")
        return
      }
      if (key.name === "b") {
        const nextBranch: RecoveryBranch =
          branch() === "ordinary"
            ? "child-rebind"
            : branch() === "child-rebind"
              ? "parent-cascade"
              : "ordinary"
        setBranch(nextBranch)
        props.onBranchChange?.(nextBranch)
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
      return
    }
  })

  const content = createMemo(() => {
    return watchRecoveryContent({ state: props.state(), sessionID: props.sessionID })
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
    const lines: string[] = []
    lines.push(`Branch: ${branch()}`)
    lines.push(`Target session: ${props.sessionID}`)
    lines.push(`Task ID: ${props.taskID ?? "unknown"}`)
    if (branch() === "child-rebind") {
      lines.push(`Parent task: ${props.parentTaskID ?? "unknown"}`)
    }
    lines.push(
      intent() === "transfer-only"
        ? "Intent: 移交监护责任但保持暂停 (transfer-only: preserves paused state)"
        : "Intent: 恢复监护（当前缺基线不支持） (resume-monitoring: unsupported without baseline)",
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
        "WARNING: Resume-monitoring is unsupported in this build; prepare may be refused by the service.",
      )
    }
    lines.push("")
    lines.push(
      "Responsibility transfer keeps the same task and 3 cumulative attempts. No force or quota reset path exists.",
    )
    return lines
  })

  const confirmLines = createMemo(() => {
    const prep = preparedView()
    if (prep === undefined) return ["Challenge prepared."]
    return [
      `Challenge prepared for task: ${prep.taskID} (${prep.targetSessionID})`,
      `Branch: ${prep.branch}`,
      `Mode: ${prep.mode}`,
      `Intent: ${prep.intent === "transfer-only" ? "移交监护责任但保持暂停" : "恢复监护"}`,
      `Terms Digest: ${prep.termsDigest}`,
      `Review Summary: ${prep.reviewSummary.slice(0, 80)}…`,
      `Expires: ${formatWatchTime(prep.expiresAt)}`,
      "",
      "Notice: Transfer of watchdog responsibility only; does not resume business work or reset attempts.",
    ]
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
          {content().columns.length > 0 && (
            <text_table
              style={tableStyle(content().columns, content().rows, props.palette())}
            />
          )}
          <text fg={colour("muted")}>
            {busy()
              ? "Working…"
              : "c: configure · enter/r: review · esc: close"}
          </text>
          <text fg={colour(content().noteTone)}>{content().notes.join("\n")}</text>
        </>
      )}

      {stage() === "configure" && (
        <>
          <text fg={colour("base")}>
            Selected branch: <b>{branch()}</b> (press b to cycle: ordinary / child-rebind / parent-cascade)
          </text>
          <text fg={colour("base")}>
            Selected mode: <b>{mode()}</b> (press tab to toggle: alert / limited-correction)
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
                ? "移交监护责任但保持暂停 (transfer-only)"
                : "恢复监护（当前缺基线不支持） (resume-monitoring)"}
            </b>{" "}
            (press i to toggle)
          </text>
          {intent() === "resume-monitoring" && (
            <text fg={colour("error")}>
              Notice: Resume-monitoring requires new observation baseline; this build does not support it.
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
          <text fg={colour("base")}>
            {busy() ? "Working…" : "y: declare + prepare challenge · e: reconfigure · n: cancel"}
          </text>
        </>
      )}

      {stage() === "confirm" && (
        <>
          <text fg={colour("base")}>{confirmLines().join("\n")}</text>
          <text fg={colour("base")}>
            {busy() ? "Working…" : "y: confirm transfer · n: cancel"}
          </text>
        </>
      )}
    </box>
  )
}
