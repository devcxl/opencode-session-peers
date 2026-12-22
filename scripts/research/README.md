# Research scripts

Opt-in research harnesses and probes. Nothing here is loaded by the plugin at
runtime or shipped as a production entry point; several runners require explicit
`*_CONFIRM=1` environment variables, a pinned isolated `opencode` binary and a
scratch tree under `/tmp/opencode`. They never touch the live user service,
registry or sessions.

| Directory | Ticket | Covers |
| --- | --- | --- |
| `watchdog/61/` | #61 | Positive protocol runner, stub and isolated runtime probe |
| `watchdog/63/` | #63 | Real-host delegation runner, protocol helpers and stub |
| `watchdog/64/` | #64 | Observation journal probes (W1–W10), scenario runners, probe plugins and recovery facts |
| `watchdog/ledger/` | #57 | SQLite watchdog ledger atomicity and handover validation |
| `watchdog/observation/` | #56 | Conservative watchdog idle/wait/observation validation |

Research notes for these scripts live in `docs/research/watchdog/`.
