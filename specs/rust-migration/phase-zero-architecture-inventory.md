# Rust migration — Phase Zero architecture inventory (SRC-559 / WAVE A)

Baseline: this repository, working tree of 2026-12-06 (staged build `4d2e573f` exe /
`a8cab7d8` asar, see `phase-zero-baseline.md`). This is one migration map, not a
rewrite plan. Fields are intentionally coarse: they record what exists, what owns
state, and what a Rust replacement would have to preserve.

## Layer map

| Component | Responsibility | Depends on | Public contract | State owner | Language | Measured / known cost | Correctness risks | Existing tests | Rust fit | Prerequisites | Rollback |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `packages/desktop` (Electron main, preload) | Window/tray lifecycle, host process supervision, launcher, IPC bridge, updates | Electron, Node, `@zcode/rpc`, `@zcode/services` | Desktop IPC channels, window and tray model, launch marks, host bootstrap | Electron main process; app data dirs | TypeScript | 1,483 tracked source files; 36 GB working dir incl. artifacts | Host restart/tray reveal races, single-instance ownership, process-tree cleanup | desktop `zaicode*` tests, tray/soak harnesses | Low initially: Tauri only after native Host boundaries | Tauri compatibility study; WebView2; installer/update parity | Keep Electron bundle; staged `dist-next` swap |
| `packages/ui` (React renderer) | Golden Default Wintage UI, conversation, queue/guide surfaces, settings, Director/Reviewer consoles | React, `@zcode/shared`, RPC client | `zcode-protocol-v4` commands/events, view models, component testids | Renderer memory; durable facts always in Host | TypeScript/React | 2,107 tracked source files; ~2,700 UI tests | View-model drift, optimistic state vs authoritative ACK, history replay | `test/zaicode*.test.ts` (full family) | Keep TS/React (source explicitly keeps frontend) | none | n/a |
| `packages/shared` | Protocol schemas, command payloads, event projections, storage config | zod, contracts | `zcode-protocol-v4` schemas; SQLite setting schemas | none (pure) | TypeScript | 271 tracked source files | Wire/schema skew breaks both ends | shared `zaicode*` tests | High for pure hot validators only; not first pilot | contract boundary | n/a |
| `packages/services` | ZAICODE system services: process resource sampling, project ownership, audits, Director policy helpers | OS APIs, shared | Service results consumed by desktop/host | Sampling caches; durable audit stores | TypeScript | 353 tracked source files; T-717 B10 mean read 386 ms | PID reuse, stale samples, machine-normalized CPU/RAM, scan cost | services `zaicode*` tests; T-717 matrix | High for process-tree/sampling pilot (coarse snapshot boundary) | N-API toolchain or sidecar; Windows API review | Keep TS sampler behind a switch |
| `apps/zcode-cli/packages/core` | Agent runtime: turns, queue/guide, tools, streaming, persistence, goals, recovery | adapters, contracts, shared | Runtime methods consumed by bootstrap; session-event facts | Active turn, queues, session store | TypeScript | 512 tracked source files; T-729 latency ledger shows provider wait vs tool time | Turn ownership, exactly-once queue effects, crash recovery | core `test/*.test.ts` | Low first: async semantics and SQLite ownership make it a late wave | explicit host boundary (WAVE G) | Keep Node runtime as fallback |
| `apps/zcode-cli/packages/bootstrap` | V4 command gateway, session lifecycle, projections, recovery, protocol bridge | core, adapters, shared | `zcode-protocol-v4` command handlers, session create/resume/delete, projections | Session records, gateway READY promises, command inbox | TypeScript | 237 tracked source files | Recovery routes, projection drift, command dedup | bootstrap `test/*.test.ts` | Low first; facade/projection hot spots later | protocol freeze; WAVE G | Node host remains authoritative |
| `apps/zcode-cli/packages/adapters` | SQLite session store, retention/trash, exec, model HTTP, logging, MCP transports | node:sqlite, fs, net | `SessionStorePort`, model runner, execution adapter | SQLite DB (`db.sqlite`), durable queue/inputs, trash snapshots | TypeScript | 205 tracked source files; retention passes measured in tens–hundreds ms | Hard-delete history loss (T-744), migration order, busy retries | adapters `test/*.test.ts` | Medium later: retention/eligibility queries are SQLite-bound, not CPU-bound | DB ownership/cutover contract | existing store unchanged |
| `apps/zcode-cli/packages/contracts` | Branded IDs and shared contract types | zod | cross-package types | none | TypeScript | 113 tracked source files | type erosion at boundaries | typecheck | none (types only) | n/a | n/a |
| `apps/zcode-cli/packages/cli` | Entry point, command parsing, process lifecycle | bootstrap, core | `zcode.cjs` argv/stdout/stderr contract | process | TypeScript | 81 tracked source files | startup/exit behavior | cli tests | Low | n/a | n/a |
| `packages/rpc` / `packages/server` / `packages/client` | App-server transport, HTTP/WS surface | Node HTTP/WS | RPC envelopes, app-server API | server process | TypeScript | 24 MB / 61 MB dirs (incl. deps) | orphan app-servers (historical mean 19.44 concurrent) | server tests | Medium: transport hot paths later | protocol freeze | keep Node server |
| `packages/provider` / `provider-node` / `model-option-map` | Provider normalization, model option metadata | fetch, shared | provider adapter contract | config store | TypeScript | 23 + 18 + 8 files | provider skew, retry/failure classification | provider tests | Low: I/O-bound | n/a | n/a |
| `dynamic-workflow*`, `node-repl-host`, `tui`, `browser-use-plugin` | Scripted workflows, embedded Node REPL, terminal UI, browser automation | core, MCP | workflow scripts/activities, REPL, agent plugin | run state in core | TypeScript | 90 + … files | sandboxing, child process control | package tests | Low first | n/a | n/a |
| `packages/web` | Web shell build for the same UI | UI, server | web entry | browser | TypeScript | 17 tracked source files | parity with desktop | build only | none | n/a | n/a |
| SAIPEN integration (`zaicodeSaipen*`, tool wrappers) | Launcher handshake, phases, memory reads, continuation authority | external `_SAIPEN` CLI | SAIPEN JSON protocol, STATE/BOARD/LOG | SAIPEN project dirs (outside product) | TypeScript caller | not measured here | authority/valve regressions | UI SAIPEN tests | none (external owner) | none | n/a |
| Session persistence (SQLite) | Sessions, messages/parts, queue inputs, goals, usage, settings, retention/trash | node:sqlite | schemas in DB migrations; `SessionStorePort` | DB file + WAL | SQL via TypeScript | db.sqlite 387 MB; WAL 29 MB on this machine | simultaneous writers, cascade deletes, migration reversibility | store/recovery/lifecycle tests | Rust could own this one day; not the first pilot | reversible migration + backup proof | copy-on-write DB swap |

## Reusable ZAICODER candidates

Not inspected in this repository. ZAICODER lives outside this work tree; any reuse
must be verified independently (license, API, tests) before transplant. Do not
copy architecture blindly.

## Explicit non-goals for the first waves

- No Electron/Tauri replacement before native Host boundaries exist (WAVE I).
- No React rewrite; the source contract keeps the frontend.
- No line-by-line translation of the Node Host; ownership/state machines must
  improve correctness, not just syntax.
- No migration before the outstanding P0 correctness batch is tracked or
  resolved (see T-735/T-744 and the `SOURCE-RECOVERY` evidence).

## Risks recorded

1. The product is a live operator tool. Every cutover must keep a working
   fallback and never lose conversation data.
2. Windows is the shipping target: Rust Anything's recording sandbox is
   unavailable there (macOS sandbox-exec / Linux bubblewrap only).
3. The MSVC linker is not on PATH on this machine; `stable-x86_64-pc-windows-gnu`
   builds, but a Node N-API addon needs an MSVC-compatible toolchain or an
   out-of-process sidecar.
