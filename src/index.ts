/**
 * The plugin definition.
 *
 * The host accepts a plain `{ id, setup }`, and `Plugin.define` is an identity
 * function, so the object below is the whole runtime contract — importing the
 * plugin package for its `define` would only add a dependency we would have to
 * ship. `satisfies` still checks the object against the host's `Plugin`
 * interface, and every host import here is type-only.
 *
 * `setup` hands the context straight to the host layer and works with the port
 * it returns; this file is wiring, not behaviour.
 */

import { randomUUID } from "node:crypto"

import type { Plugin } from "@opencode/plugin"

import { watchCommand } from "./actions/watch-command.ts"
import { watchDelegationRpc, watchDelegationViewRpc } from "./actions/watch-delegation-rpc.ts"
import { watchGrantRpc } from "./actions/watch-grant-rpc.ts"
import { watchRpc } from "./actions/watch-rpc.ts"
import { parseConfig } from "./config.ts"
import { describeError } from "./domain/errors.ts"
import { createHost } from "./host/index.ts"
import { watchLedgerPath } from "./host/watch.ts"
import { startRoster } from "./peers/roster.ts"
import { SESSION_PEERS_RPC } from "./rpc.ts"
import { PEERS_SKILL, SUPERVISOR_SKILL } from "./skill.ts"
import { rosterPayload } from "./surface.ts"
import { peersTool } from "./tool.ts"
import { sessionAtLocation } from "./watch/access.ts"
import { createDelegationAuthority, createScopeFactReader } from "./watch/delegation-authority.ts"
import { createCorrectionExecutor } from "./watch/executor.ts"
import { createWatchObserver } from "./watch/observe.ts"
import { createRecoveryEvidencePort } from "./watch/recovery-evidence-port.ts"
import { createTaskStopCoordinator, type TaskStopCoordinator } from "./watch/task-stop.ts"
import { watchRecoveryRpc } from "./watch/recovery-rpc.ts"
import { createWatchApplication } from "./watch/service.ts"
import { coordinateWatchShutdown } from "./watch/shutdown.ts"

export const PLUGIN_ID = "session-peers"

export default {
  id: PLUGIN_ID,

  async setup(context) {
    const host = createHost(context)

    // Options are user input: report what was ignored, once, at load.
    const warn = (message: string) => console.warn(`[${PLUGIN_ID}] ${message}`)
    const { config, warnings } = parseConfig(host.options)
    for (const warning of warnings) warn(warning)

    // The watchdog is opened lazily on the first watch operation or context
    // hook. Enrolling records this activation as the owner; a reload gets a new
    // activation and therefore observes the old task without adopting it.
    let announceWatch: (() => void) | undefined
    let observer: ReturnType<typeof createWatchObserver> | undefined
    let taskStop: TaskStopCoordinator | undefined
    const activationID = randomUUID()
    let watchRef: { isClosing(): boolean } | undefined
    const scopeOf = createScopeFactReader({
      configScope: config.scope,
      directory: host.location.directory,
      sessions: host.sessions,
      peers: host.storage.peers,
    })
    const correctionPolicy = {
      observationMs: config.watch.correctionObservationMs,
      windowMs: config.watch.correctionWindowMs,
    }
    // The controlled recovery channel reuses this fresh, location-bound scope
    // read. It is a port, not a cached fact.
    const recoveryScopeFor = async (sessionID: string) => {
      if (!(await sessionAtLocation(host.sessions, sessionID, host.location.directory))) return null
      const scope = await scopeOf(sessionID)
      return scope === null
        ? null
        : { directory: host.location.directory, peerScope: scope.scope }
    }
    const recoveryEvidence = createRecoveryEvidencePort({
      runtime: host.runtime,
      source: host.sessionObservation === undefined
        ? undefined
        : {
            observation: host.sessionObservation,
            permissions: host.permissions,
            asks: host.storage.asks,
            replies: host.storage.replies,
          },
      now: () => host.scheduler.now(),
    })
    const watch = config.enabled
      ? createWatchApplication({
          ledgerPath: watchLedgerPath(),
          activationID,
          runtime: host.runtime,
          now: () => host.scheduler.now(),
          onChanged: () => announceWatch?.(),
          sessionAtLocation: (sessionID) =>
            sessionAtLocation(host.sessions, sessionID, host.location.directory),
          observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
          policy: correctionPolicy,
          delegation: (ledger) =>
            createDelegationAuthority({
              ledger,
              sessions: host.sessions,
              scopeOf,
              activationID,
              closing: () => watchRef?.isClosing() ?? true,
              now: () => host.scheduler.now(),
            }),
          // Observation has a separate, currently empty runtime whitelist.
          // A present host method or correction tuple does not enable recovery.
          onTaskPaused: (task) => taskStop?.begin(task),
          recoveryPort: () => ({
            scope: recoveryScopeFor,
            ...(recoveryEvidence === undefined ? {} : { evidence: recoveryEvidence }),
            sessionFacts: async (sessionID) => {
              try {
                const session = await host.sessions.get(sessionID)
                return { parentID: session.parentID ?? null, directory: session.directory }
              } catch {
                return null
              }
            },
          }),
        })
      : undefined
    watchRef = watch

    const correctionAuthority = watch?.correctionAuthority()
    const executor =
      watch === undefined || correctionAuthority === undefined
        ? undefined
        : createCorrectionExecutor({
            authority: correctionAuthority,
            observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
            refreshObservation: async (taskID) => (await observer?.refresh(taskID)) ?? null,
            markOwnReservation: (taskID, fromVersion, toVersion) =>
              observer?.markOwnReservation(taskID, fromVersion, toVersion),
            sameLocation: (sessionID) => sessionAtLocation(host.sessions, sessionID, host.location.directory),
            checkDelegatedAuthority: (taskID) => watch.checkDelegatedAuthority(taskID),
            runtime: () => {
              const status = watch.status()
              return {
                appVersion: status.appVersion,
                platform: status.platform,
                arch: status.arch,
                sqliteVersion: status.sqliteVersion,
                journalMode: status.journalMode,
                synchronous: status.synchronous,
                busyTimeoutMs: status.busyTimeoutMs,
                filesystem: status.filesystem,
              }
            },
            delivery: host.correctionDelivery,
            activationID,
            now: () => host.scheduler.now(),
            policy: correctionPolicy,
            warn,
          })

    // A disabled plugin publishes nothing: peers must not see a session that is
    // not listening, and its own session is told why nothing happens.
    const roster = config.enabled ? await startRoster({ config, warn, ...host }) : undefined

    const setScope = async (sessionID: string, scope: string) => {
      if (roster === undefined) throw new Error("the plugin is disabled at this location")
      const peer = await roster.setScope(sessionID, scope)
      if (peer === undefined) throw new Error("this location does not serve that session")
      return { scope: peer.scope }
    }

    await host.commands.registerScope(async (sessionID, input) => {
      const scope = input.trim()
      if (scope === "") throw new Error("usage: /peers-scope <scope>")
      await setScope(sessionID, scope)
    })

    // The server-side entry is a control path, not a visible panel: no branch
    // prompts a model or generates text. The TUI registers the visible command.
    await host.commands.registerWatch(async (sessionID, input) => {
      await watchCommand(
        { watch, sessions: host.sessions, directory: host.location.directory },
        sessionID,
        input,
      )
    })

    // The RPC surface is registered either way, because a disabled location
    // answering `enabled: false` is what lets a reader tell "off here" from
    // "not loaded here". It is the plugin's public surface for other plugins:
    // versioned, and documented in `src/rpc.ts`.
    const surface = await host.rpc.register(SESSION_PEERS_RPC, {
      roster: (input) =>
        rosterPayload({
          config,
          roster,
          sessionID: inputString(input, "sessionID"),
          scope: inputString(input, "scope"),
        }),
      async setScope(input) {
        const sessionID = inputString(input, "sessionID")
        const scope = inputString(input, "scope")
        // The host validates against the definition's schema first; this only
        // turns `unknown` into the two strings the handler was promised.
        if (sessionID === undefined || scope === undefined) {
          throw new Error("setScope needs a session id and a scope")
        }
        return setScope(sessionID, scope)
      },
      watch: (input) =>
        watchRpc(
          {
            enabled: config.enabled,
            watch,
            observe: observer,
            sessions: host.sessions,
            directory: host.location.directory,
            watchConfig: config.watch,
          },
          input,
        ),
      watchGrant: (input) =>
        watchGrantRpc(
          {
            enabled: config.enabled,
            watch,
            sessions: host.sessions,
            directory: host.location.directory,
          },
          input,
        ),
      watchDelegation: (input) =>
        watchDelegationRpc(
          {
            enabled: config.enabled,
            watch,
            sessions: host.sessions,
            directory: host.location.directory,
          },
          input,
        ),
      watchDelegationView: (input) =>
        watchDelegationViewRpc(
          {
            enabled: config.enabled,
            watch,
            sessions: host.sessions,
            directory: host.location.directory,
          },
          input,
        ),
      watchRecovery: (input) =>
        watchRecoveryRpc(
          {
            enabled: config.enabled,
            watch,
            sessions: host.sessions,
            directory: host.location.directory,
            scopeFor: recoveryScopeFor,
          },
          input,
        ),
    })

    // Mutations nudge the panel after the ledger commit; the event carries no
    // task value, so a reader that starts late still takes a snapshot.
    announceWatch = () => {
      void surface
        .emit("watchChanged", { at: Date.now() })
        .catch((error) => warn(`could not announce a watch change: ${describeError(error)}`))
    }

    // Observation is started only after the RPC surface exists, so an alert
    // commit can nudge the panel. It uses the host's scheduler and event stream;
    // it never prompts or generates text.
    observer =
      watch === undefined
        ? undefined
        : createWatchObserver({
            config: config.watch,
            directory: host.location.directory,
            sessions: host.sessions,
            permissions: host.permissions,
            events: host.events,
            scheduler: host.scheduler,
            store: watch,
            asks: host.storage.asks,
            replies: host.storage.replies,
            onChanged: () => announceWatch?.(),
            onSample: (taskID) => executor?.kick(taskID),
            warn,
          })
    observer?.start()
    if (executor !== undefined && observer !== undefined && watch !== undefined) {
      taskStop = createTaskStopCoordinator({
        executor,
        observer,
        service: watch,
        warn,
      })
    }

    // The executing session meets its task in the next normal model request.
    // This hook only appends system text; it never starts a turn. A host without
    // the hook still keeps the peers surface and the ledger usable.
    let contextInjection: { dispose(): Promise<void> } | undefined
    if (watch !== undefined) {
      try {
        contextInjection = await host.sessionContext.register((sessionID) => watch.notificationFor(sessionID))
      } catch (error) {
        warn(`the watch context hook is unavailable: ${describeError(error)}`)
      }
    }

    await host.tools.register(
      peersTool({
        config,
        sessions: host.sessions,
        storage: host.storage,
        roster,
        warn,
        handover: {
          generation: host.generation,
          versionControl: host.versionControl,
          senderDirectory: host.location.directory,
        },
        watch,
        observe: observer,
        directory: host.location.directory,
      }),
    )

    // A disabled plugin does nothing and describes nothing: its sessions are told
    // why their calls are refused, not how to use a channel that is off.
    if (roster === undefined) return () => surface.dispose()

    // Whoever reads the roster is told when a fresh read would say something
    // else; the event carries no value, because the snapshot is the truth.
    roster.observe(() => {
      void surface
        .emit("changed", { at: Date.now() })
        .catch((error) => warn(`could not announce a roster change: ${describeError(error)}`))
    })

    // Usage guidance beyond the one-line-per-action tool description: the
    // patterns, constraints and refusals a coordinating session needs. Loaded
    // on demand, so a session that never coordinates reads only the description.
    await host.skills.register(PEERS_SKILL)

    // The supervisor channel's parent-side text (ADR-0002) is a skill, not part
    // of the tool description: a parent reads it while deciding how to spawn a
    // child, which is before any tool of this plugin is in play.
    await host.skills.register(SUPERVISOR_SKILL)

    // The host calls this when the location shuts down or the plugin reloads.
    // Closing the ledger is a clean close, not a handover of watch ownership.
    return async () => {
      // Close the mutation entries synchronously before awaiting any in-flight
      // work. Receipts/grants/reports must not acquire new permits after this.
      watch?.beginClosing()
      // The executor's synchronous stopping entry clears queued work before
      // the observer is disposed and before any in-flight call is awaited.
      executor?.beginStopping()
      // Stop the observer's scheduling synchronously before waiting for the
      // executor, so proactive alerts cannot keep writing while it drains.
      observer?.dispose()
      // The executor's close is provisional. Only this internal coordinator,
      // after every tracked chain is drained, may let the ledger write proof.
      const shutdown = await coordinateWatchShutdown({
        executor,
        observer,
        watch,
        disposeLedger: () => watch?.dispose(),
        warn,
      })
      if (shutdown.report !== undefined && !shutdown.report.quiesced) {
        warn(`watch executor stopped without a quiescence record: ${shutdown.report.reason ?? "unknown reason"}`)
      }
      if (shutdown.outcome === "retained") {
        // Keep the application/ledger handle alive so a late accepted/unknown
        // outcome can still be recorded monotonically. No proof is produced.
        warn("watch shutdown retained the ledger for late facts; no quiescence proof was written")
      }
      void shutdown.cleanup.catch(() => {
        warn("watch late-fact cleanup failed after the bounded shutdown")
      })
      await surface.dispose()
      await contextInjection?.dispose()
      await roster.dispose()
    }
  },
} satisfies Plugin.Plugin

/** One optional string field of an RPC input, which the transport hands over untyped. */
function inputString(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}
