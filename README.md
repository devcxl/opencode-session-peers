# opencode-session-peers

An [opencode](https://opencode.ai) v2 plugin that lets the sessions running on one machine talk to
each other: list the other sessions, send a message, ask a question and wait for the answer, hand
over context to another session.

- One model-facing tool, `peers`, with an action enum.
- Same machine, same operating-system user: peers meet through opencode's own plugin storage and
  messages are delivered with the host's own session prompt call. There is no daemon, no socket and
  no network service.
- A read-only dialog shows the roster as a table (see [Roster dialog](#roster-dialog)); everything
  the plugin *does*, it reports to the calling model as a tool result.
- Not implemented, deliberately: cross-machine messaging, broadcast, message revocation, a standalone
  CLI. See [`SECURITY.md`](./SECURITY.md) for the trust boundary and
  [`docs/adr/`](./docs/adr) for the decisions and the alternatives that were rejected.

Version 0.1.0, in this repository. It is not published to npm yet; the install section below covers
both cases.

## Install

opencode loads a plugin from a local directory or from a package it installs itself. Only an
opencode v2 server is needed: the plugin is TypeScript source with no build step and no runtime
dependencies. Messaging is developed and measured against opencode 2.0.29; the watchdog
runtime was additionally measured on opencode 2.3.0 with embedded SQLite 3.53.4.
Stock 2.3.0 failed lifecycle provenance verification; only the separately built
`2.3.0-watchdog-location.1/linux/x64` passed the automatic-correction protocol.
See [the exact source, artifact and evidence](docs/research/watchdog/61-protocol-plan.md).
`docs/research/README.md` records the pinned versions and the host drift behind
each measurement.

The directory form below is what works today, before the first npm release:

```bash
# 1. build the tarball from a checkout
git clone https://github.com/devcxl/opencode-session-peers
cd opencode-session-peers
npm pack --pack-destination /tmp

# 2. install it into a directory of your choice, e.g. ~/opencode-plugins
mkdir -p "$HOME/opencode-plugins"
cd "$HOME/opencode-plugins"
npm install /tmp/devcxl-opencode-session-peers-0.1.0.tgz
```

The plugin now lives at `$HOME/opencode-plugins/node_modules/@devcxl/opencode-session-peers`. Add
that absolute path to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/you/opencode-plugins/node_modules/@devcxl/opencode-session-peers",
      "options": { "scope": "default" }
    }
  ]
}
```

Then restart the opencode server. The `peers` tool is available to every session the server serves;
sessions that declare the same `scope` see each other.

Alternatives:

- **A checkout, without npm.** `{ "package": "/absolute/path/to/opencode-session-peers" }` works the
  same way: the host loads `<dir>/index.ts` directly.
- **Per project.** Declare the plugin in a project's `.opencode/opencode.json` to load it for that
  project's sessions only; the repository's own harness installs the plugin as a project plugin
  using the directory form above.
- **Once 0.1.0 is on npm**, the package name can be declared instead:
  `{ "package": "@devcxl/opencode-session-peers" }`. opencode fetches a package-form plugin from the
  npm registry itself; with the name unpublished, the host's own npm run fails with `404 Not Found`
  from `registry.npmjs.org`, which is the path a published name would take. That form could not be
  verified end to end here, because the package is not published yet.

## Configure

Options are the second half of the `plugins` entry. Every option has a default, so an empty object is
valid. A value with the wrong type is replaced by the safe default and reported once at load in the
server log; `trigger` fails closed to `"never"`.

| Option | Default | What it does |
| --- | --- | --- |
| `enabled` | `true` | `false` publishes nothing and refuses every action with "disabled by configuration". |
| `scope` | `"default"` | Visibility partition. Only sessions with the same scope see each other. This is the scope a session starts in; `/peers-scope <scope>` moves the current session to another one. |
| `trigger` | `"always"` | What this session accepts from peers: `always`, `replies` (questions and answers only), `never`. Published on this session's roster record and honoured by the sender. |
| `busyDelivery` | `"steer"` | How this session receives a message while mid-turn: `steer` injects it at the next safe boundary, `queue` waits until it is idle. The recipient publishes its setting for senders to honour. |
| `replyHint` | `true` | Append the `To reply: peers({ action: "reply", ... })` line to a question. Only an `ask` carries it: a `send`, a reply and a handover leave nothing to answer. |
| `askTimeoutMs` | `600000` | How long an `ask` waits for its answer (10 minutes) before it stops waiting. |
| `rosterTtlMs` | `90000` | How long a peer record may go without a heartbeat before other instances stop listing it. The heartbeat runs at a third of this. |
| `watch.idleMs` | `120000` | Continuous trusted idle before an idle alert. Bounded to 1 second–30 minutes. |
| `watch.runningSilentMs` | `600000` | Running without target activity before an initiator warning. Bounded to 5 seconds–1 hour. |
| `watch.waitOverdueMs` | `1800000` | Fallback overdue window for a wait with no explicit deadline. Bounded to 1 minute–2 hours. |
| `watch.tickMs` | `15000` | Observation sample interval. Bounded to 250 ms–60 seconds. |

## The `peers` tool

| Action | What it does |
| --- | --- |
| `list` | Every live peer in this session's scope, this session first. Run it before addressing a peer. |
| `list-cwd` | Only the peers working in this session's directory. |
| `send` | Submit a message to one peer and report whether the host accepted it. Does not wait for the recipient to read it. |
| `ask` | Put a question to one peer and wait inside the call until it is answered, the ask timeout passes, or the turn is interrupted. |
| `reply` | Answer a question another peer is waiting on. |
| `pending` | The questions waiting for this session's answer, each with the question id to name in `replyTo`. |
| `cancel` | Request a stop to this session's local ask wait (`replyTo` names it; omit it if only one is waiting). It does not withdraw the question or stop the recipient. |
| `handover` | Summarise this session with this session's own model and send the summary to one peer, which continues the work. |
| `status` | This session's id, its scope, and whether the host is answering. |
| `watch` | Explicitly enroll, inspect, report on, pause/end, acknowledge alerts, or submit a correction receipt. Default alert-only; automatic correction is gated. See [Watching a task](#watching-a-task). |

`to` accepts a full session id, the short id `list` shows in parentheses, or a session title. An
address that matches more than one peer is refused, never guessed. A message carries text and
optional inline attachments (`file`, `snippet`, `context`); `handover` refuses attachments and a
reply reference, because its body is written by the model and it starts a new exchange.

Behaviour worth knowing before you rely on it:

- **The plugin has no offline mailbox.** It submits a `send` to the host once (ADR-0005). A successful
  submission means host admission, not that the recipient read or processed it. The `delivered: true`
  result field is retained for compatibility and means admission, not a read receipt.
- **A host error can leave delivery unknown.** The result has `outcome: "unknown"` and no `delivered`
  field: the message may already have been accepted, so retrying can duplicate it. An ask in this state
  stops waiting but retains its record so a later reply can still be routed.
- **A reply may be stored rather than read.** `outcome: "stored"` means an answer was written to the
  waiting ask's reply slot; `outcome: "accepted"` means a message was admitted by the host.
- **A timeout is not a cancellation.** After an `ask` times out, the question stays in the recipient's
  hands; a later answer is normally submitted as an ordinary message. A reply racing the end of the
  wait can still be written to the old reply slot; the plugin cannot guarantee delivery in that race.
- **Cancellation is local.** The result reports a request, not a completed cancellation; the blocked
  `ask` reports when it actually stops. It works only while the waiting call belongs to the same plugin
  instance and another call can run for that session. A session blocked in its own tool call may not be
  able to issue `cancel` itself; interrupting the turn is a separate host operation. Questions already
  submitted remain actionable, and a reply racing cancellation may require manual follow-up.
- **Ask guards are not atomic.** Ordinarily a session with an outstanding question cannot start another,
  and two sessions cannot ask each other. Simultaneous calls can pass the read-before-write checks, so
  these are not cross-process mutual-exclusion guarantees. While a session holds an unanswered question,
  a `send` to anyone but the asker is refused.
- **Peers expire.** A session whose host stopped running disappears from `list` after `rosterTtlMs`.
- **Delivery uses the latest observed status.** An idle recipient is queued. When its status or
  `busyDelivery` declaration is unknown, a sender queues rather than steering on a guess; status can
  change between observation and delivery. Older plugin instances may not honour this declaration.
- **A peer appears once its host has noticed it.** An instance can only learn that a session exists from an
  event about it — being created counts — or from one call that reads the roster by that session itself:
  `list`, `list-cwd`, `send`, `ask`, `reply` or `handover`. (`status`, `pending` and `cancel` do not publish
  the caller, so a session that only checks its own status stays invisible to everyone else.) A session
  that has been idle since its location's instance started is therefore simply not on the roster yet, even
  though the tool is available inside it; the fix is one turn. This is why an empty `list` usually means
  "nobody has done anything yet", not "nothing is running".

## Watching a task

A session can explicitly enroll one task for observation. A session being idle is not a watched
task. This slice targets only the calling session (the open session served at this plugin location in `/peers-watch`),
with a real goal and an idempotency key; another session cannot yet be enrolled:

```ts
peers({ action: "watch", watch: {
  operation: "enroll",
  requestId: "stable-request-id",
  goal: "Ship the parser fix and its tests",
} })
```

The default mode is **alert-only**. Enrollment, reading, pausing and ending never prompt a model,
generate text or interrupt a session. Limited correction exists behind a separate controlled grant
and a verified-runtime gate; stock hosts remain alert-only. Only the exact repaired
host tuple documented below is supported. No config, environment variable or model input
can bypass the runtime gate. The executing session sees the task
reference and reporting protocol in its next normal model context; no extra turn is started, and
the raw goal is not copied into that system notice (read it with `watch show`). Completion is not
the same as ending supervision: a `completed` report ends the watch because the business task is
done, while a manual `end` records that supervision stopped without claiming success. Pausing
stops new proactive monitoring reminders and corrections, not the business session or its normal
reporting protocol. A paused task still holds the session's one live watch slot, and real state
changes or completion can still be reported in normal turns.

Report only a real state change or new result, with the version read from `watch show`:

```ts
peers({ action: "watch", watch: {
  operation: "report",
  taskID: "…", expectedVersion: 2, reportId: "new-report-id",
  kind: "progress",
  evidence: { summary: "Parser fixtures pass", reference: "test/parser.test.ts:42" },
} })
```

`begin` needs no evidence; `progress` and `completed` need `summary` and `reference`; `waiting`
needs `waitKind`, `waitFor`, `reason` and `reference`; `blocked` needs `reason`. A reported wait may
carry `waitID` and `waitUntil`; a later report clears only the named wait with `clearsWaitID` plus
`clearEvidence`. Repeated report ids with the same evidence are idempotent; a stale version or a
different payload is refused.

The panel separates the business task, supervision, authorization, actual capability,
observation, activity, waits, permanent attempts, receipt/recovery and persistent alerts. Observation uses execution lifecycle events,
the target's own text/step/tool/shell activity and same-location permission/ask snapshots; missing
terminals, a busy time newer than idle, a failed/interrupted last run, event gaps, reloads and
unavailable form/retry snapshots are shown as `unknown`/degraded rather than inferred as idle. An
idle candidate needs two separated samples and the configured idle window. A normal wait suppresses
idle alerts; a wait with no earlier deadline is only notified after `watch.waitOverdueMs` to the
initiator. Alerts are persisted one per continuing problem, are not prompts, can be acknowledged
(read-only) and include resolved history; an acknowledgement never resets a task or quota.

The authority for task identity, state and history is a plugin-owned SQLite ledger under
`$XDG_STATE_HOME/opencode-session-peers/watchdog/` (or `~/.local/state/...`). It is not the
shared plugin storage. The ledger validates its identity anchor, canonical path and SQLite build,
uses `0700`/`0600` permissions, and fails closed rather than recreating a missing or mismatched
database. Observation is intentionally partial: it does not prove goal progress or single-host
uniqueness, and restoration is never automatic. Event-only wait coverage requires observing
the session's own same-location `session.created` from creation; an existing session without that
event remains `unknown`/`partial` even after a fresh terminal, because a form or retry wait may
predate observation.

**Limited correction is explicit and currently closed by default.** The ledger permits up to
three permanent automatic attempts per task. Before any
send it requires a controlled grant, the current activation, a trusted idle candidate, no wait or
new input, a same-location target, an unfinished task and a verified runtime tuple. The static
whitelist contains only `2.3.0-watchdog-location.1/linux/x64`, the isolated repaired-host build
whose full protocol passed; it does not include stock `2.3.0` or imply support for later versions.
The server never accepts model-reported consent, a config switch or a `forceCapability` value.
Unsupported runtimes report automatic correction as unavailable. When that task's own gates are ready on a
verified runtime, the capability payload says `correction: "bounded"`; it never opens manual
`correct`. The `recovery` capability describes direct/model-facing resume and ownership takeover,
not the evidence-based recovery confirmation of an existing attempt, and a displayed safety pause is
not a resume control.

A grant is not a model tool action: `peers({ action: "watch", watch: { operation: "grant" } })` is
refused. The user reviews the terms in the controlled TUI surface and the private `watchGrant` RPC
performs `prepare` then one `confirm` with the explicit
`deployment: "single-host-same-location"` declaration. That declaration is a deployment statement,
not proof that no other service exists, and the same-OS-user boundary is not authentication. The
model can request that the user review a grant; it cannot confirm one.

Ownership transfer is a separate controlled review. The model-facing/direct `transfer` and `resume`
actions remain unavailable. The TUI recovery flow can prepare and confirm an alert-mode
`transfer-only` for the same task; it requires the old executor's closed stop proof, no unresolved
attempt or receipt, current scope/authorization and an explicit review. It preserves the current
watch state (it is not an automatic resume), there is no force or clear-unknown control, and it
never resets the cumulative three-attempt budget. The alert-mode transfer-only review does not check
target waits or host inbox state and does not prove them clear; it does not establish that no target
wait is pending or that the inbox is clear. `resume-monitoring` and limited recovery remain unavailable in
production because no observation runtime tuple is verified.

Each correction round persists its start, deadline and effective policy at the first reservation.
`watch.correctionObservationMs` defaults to 300000 ms (5 minutes between attempts; range
300000–3600000); `watch.correctionWindowMs` defaults to 1200000 ms (20-minute round; range
300000–7200000). Invalid values fall back with a load warning. Reload, regrant, reconfirmation and
configuration changes never extend an active round. A normal wait or verified recovery closes that
round; a cleared wait needs fresh idle evidence and all gates before another round. The three-attempt
quota is cumulative across rounds: aborted or unknown attempts never refund. Unresolved attempts on
a session block automatic correction for a new task there, including after end and re-enrollment.

**Direct-child monitoring requires its own controlled grant.** The user reviews `watchDelegation`
terms, then prepares and confirms the specific child and mode. Enrollment verifies the real host's
one-hop `parentID`, the same location and a known matching plugin scope (a plugin fact, not host
proof). Descendants, cross-scope targets and unknown facts are refused. After the grant, the parent
can enroll an already-created child's existing work:

```ts
peers({ action: "watch", watch: {
  operation: "delegate",
  taskID: "parent-task-id", expectedVersion: 2,
  targetSessionID: "existing-direct-child-id",
  requestId: "stable-child-watch-id", goal: "Ship the child's assigned parser tests",
  mode: "alert",
} })
```

Non-self `enroll` uses the same checks. `limited-correction` may be selected only within the
controlled delegation grant; enrollment then derives the child's correction grant in the same
transaction, without bypassing runtime or observation gates. No grant or enrollment creates a
child, replays work or starts an extra turn. Only the actual child may report or receipt its task.
The parent may read authorized child state and persistent alerts; these do not prompt the parent.
The host's own child-completion reports can still wake the parent; watchdog monitoring does not
suppress or replace that native behavior.
Revocation or changed parent/scope facts blocks future admission, preserves attempts and cannot
retract an accepted message. Repeating an identical enrollment request returns its history; a new
explicit request is a new supervision decision, not a quota or unresolved-attempt bypass.

When a correction prompt actually arrives, it carries the task, attempt and one opaque correlation
in a concrete `peers` call. Before any business step, the target submits that call with
`operation: "receipt"`. Only `continuePermit: true` for that attempt permits the smallest next step;
a duplicate receipt returns no second permit. The correlation is never exposed by `watch show`.
A permit does not close the attempt by itself. It stays pending until a real current-target report:
`progress` with a new result reference becomes recovered; `completed` with a new result reference
records business completion but leaves the attempt `receipted`, not recovered; a new active
`waiting` report closes the correction round as a normal wait, not as recovery or completion.
Pause/end alone, target activity only, an old/reused reference, a non-target reporter, or an
overdue/cleared wait does not close it. A correct receipt without a permit records the known
instruction as seen/refused and starts no business. Queue admission is not a read receipt, the last
check and the host enqueue are not atomic, and an already admitted message cannot be retracted.

Reload does not inherit correction authority: a new activation observes and shows a safety pause,
an old receipt is recorded as seen but issues no permit, and reload itself invents no quiescence
proof or ownership takeover. A later controlled recovery review still needs the old executor's real
closed stop proof. Manual pause/end and safety pause never interrupt the business session.
A general `/peers-watch` command and the panel share the same application path.

The plugin registers two skills, both loaded on demand. `session-peers` covers how to use the tool
for coordination: which action fits which situation, the rules above in more detail, the failure
codes a caller should handle, and what the plugin deliberately does not do.
`session-peers-supervisor` covers the parent side of the subagent rule below.

## Subagents

A subagent session reaches the session that spawned it through the same tool. One caveat comes from
the host, not this plugin: a parent that spawned its child in the foreground is parked inside the
`subagent` call and cannot read its inbox until that call returns. An `ask` to such a parent is
refused at once with guidance instead of waiting out the timeout, and a `send` is delivered but read
only when the call returns. **A parent that wants to be asked must spawn the child with
`background: true`.** The plugin registers a skill with this text, so a parent sees it while deciding
how to spawn (ADR-0002).

## Roster dialog

The same package ships a TUI half, exported as `./tui`. It renders nothing until it is asked: `/peers`
at the prompt, or `Session peers` in the command palette, opens the host's own dialog with the roster as a table — one row per live peer, one column per fact (session, id, directory, status, marks) —
under a header that names the scope and says that only sessions loading the plugin appear. The rows
update while the dialog is open. This session's own row is drawn in a table of its own above the
peers, so it stays visible while their table turns over. A page holds at most eight
peers (fewer on a short terminal): `←`/`→` or `PageUp`/`PageDown` flip pages, and a footer under the
table says which page is on screen. When the session's scope is not `default`, `g` shows the default
scope and `g` again comes back to the session's own; the preview only changes what the dialog reads.
It is a view and nothing else: no action sends, asks or replies from it.

A session's partition is not fixed by configuration. `/peers-scope <scope>` at the prompt moves the
current session into that scope — the configured value is where it starts — and the move is
published on its roster row, so `list`/`send`/`ask` (and every other session's view) follow it.
The server registers this command for clients that support OpenCode's server commands, without
requiring the TUI plugin. The TUI also offers its local command with a confirmation toast. Clients
that do not expose server commands can use the `setScope` RPC instead.

Declare it in the TUI's own config, `~/.config/opencode/cli.json` (the server half stays in
`opencode.json` as above):

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [{ "package": "/absolute/path/to/opencode-session-peers" }]
}
```

The dialog reads the server plugin through a versioned RPC surface — id `session-peers.v1`, methods
`roster` and `setScope`, one event `changed` — which is exported as `./rpc` for other plugins: one
call when the dialog opens, then the plugin's own change events, with a slow refresh under them. It resolves
the roster of the location the TUI runs in and asks no other location, so opening it never starts
plugin instances in someone else's directory. What it cannot know, it says: a session whose instance
has not seen it run is shown as `unknown` with the reason, and an empty table names which of the
three situations it is — nobody in this scope loads the plugin, everybody in it went quiet, or the
live sessions are in another scope.

## How it works

Each plugin instance publishes the sessions it serves to opencode's plugin storage — shared per
plugin id across every location and durable across restarts — with a heartbeat, and reads the whole
registry back. Delivery is one `ctx.session.prompt` call, so a session in another project directory
or another server process on the same machine is reached the same way. Questions and answers route
through the same storage, which is what lets the instance that serves the answering session be a
different one from the blocked asker. [`docs/research/`](./docs/research) holds the version-pinned
measurements this rests on, and [`CONTEXT.md`](./CONTEXT.md) the vocabulary.

## Security

The trust boundary is the operating-system user, not the plugin: no credential is read, no traffic
leaves the machine, and no peer authentication exists. Any same-user process that can reach the
rendezvous can register as a peer and read or write messages. [`SECURITY.md`](./SECURITY.md) states
the boundary, what a same-user process can still do, and the refusals that are deliberate.

## Development

```bash
bun install
bun test          # unit and seam tests
bun run typecheck
bun run harness   # boot a throwaway opencode instance and check the plugin loads
bun run harness --stub   # drive two sessions through the harness's own stub model, offline
bun scripts/harness/cross-process.ts /path/to/existing/scratch  # two isolated servers, shared database
bun run harness --help
```

`bun run harness` is the structural pass and needs no model and no credentials. `--stub` adds the
driven pass: the harness starts a tiny OpenAI-compatible stub on loopback, installs it as the
instance's model provider, and asserts that a message sent from the session in one scratch project
appears in the session in the other. It also drives the ask chain both ways: a question the peer
answers comes back with the peer's own words, and a question it leaves unanswered comes back with the
timeout text after the configured `askTimeoutMs` — the harness sets one in the plugin options, so the
pass can tell "nobody answered" from "the chain is broken", and can tell either from a wait that ran
on the ten-minute default. It is deterministic and offline; `--model <provider/id>` remains
the opt-in pass that drives real hosted turns with the developer's own credentials.

The cross-process experiment starts two isolated servers sharing a scratch database and verifies
that `ask` and `reply` actually execute in different process IDs. It requires an explicit scratch
parent and fails if the host runs both tools in the same process. It does not prove cross-process
cancellation or atomicity of concurrent calls.

The harness owns its own XDG directories, database and port, hashes the developer's
`~/.local/state/opencode/service.json` before and after the run, and never touches the live service.
[`docs/development-plan.md`](./docs/development-plan.md) describes the module boundaries and the
milestones; [`CONTEXT.md`](./CONTEXT.md) and [`docs/adr/`](./docs/adr) record the vocabulary and the
decisions.

The behaviour being ported is [`nicobailon/pi-intercom`](https://github.com/nicobailon/pi-intercom)
v0.17.0 (MIT), re-expressed on opencode's plugin API rather than on a broker daemon. This project is
not affiliated with it.

## License

MIT
