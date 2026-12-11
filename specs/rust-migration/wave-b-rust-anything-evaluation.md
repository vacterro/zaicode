# WAVE B — Rust Anything compatibility and security evaluation (SRC-559)

Evaluated 2026-12-06. Repository: <https://github.com/erkamyaman/rust-anything>.

## Pinned reference

- Commit: `cd835764c9c8959eeb98b708ad5c398a57b69317`
  (`fix(obligations): refuse attest, waive and --check in a folder with no source (#1758)`, 2026-12-06)
- License: MIT (`LICENSE-MIT`, Copyright 2026 Erkam Yaman).
- Distribution: crates.io (`rust-anything`), npm (`rust-anything`), Scoop on
  Windows, Homebrew/apt/Nix on Unix, `.deb` per release.
- Runtime model: local CLI + MCP server + agent skill; no account, no telemetry,
  no cloud. Network is used only when the operator/agent runs Cargo, package
  managers, or the RustSec database during `gate`.
- TypeScript/JavaScript support is marked **Verified** in the project's own
  matrix (ESLint, Prettier, json-server, Fuse.js, vercel/ms).

## What it actually does

It does not translate. `analyze` ranks port candidates model-free; `go` profiles
the workload, bridges the hottest portable function, records real behavior,
hands the port to the coding agent, and gates the result (`cargo fmt`, clippy,
tests, `unsafe` check, stub check, recorded-case diff). `enable`/`disable` switch
a port on/off. Its own documentation says the gate is additional evidence, not a
replacement for integration, SAIPEN, or packaged acceptance — which matches the
SRC-559 contract.

## Security and permissions findings

1. **`rust-anything setup` writes agent configurations** for Claude Code, Codex,
   Cursor, Gemini CLI and OpenCode. SRC-559 explicitly forbids automated setup
   overwriting existing agent configurations. Decision: do not run `setup` in
   this workspace. If the tool is adopted, install the binary only
   (`cargo install --locked --root <scratch>` or an isolated npm prefix) and
   invoke it directly.
2. **Recording runs the original's real code.** `record`/`app record` need a
   copy and a test database. `--sandbox` exists only for macOS (sandbox-exec)
   and Linux (bubblewrap, and that path has not been exercised); it is not
   available on Windows. SRC-559 already requires Windows isolation to be
   established separately. Decision: recording must run in a disposable
   worktree/profile with no production credentials or user databases, and on
   Windows inside a disposable VM/container until an equivalent sandbox exists.
3. No telemetry, no account, MIT-licensed, single maintainer-led project.
   Supply-chain review must pin the commit/crate version and review the release
   artifacts before any use in a licensed product build.
4. Keep the tool out of the shipped payload: it is a development/verification
   aid, not a runtime dependency.

## Verdict

**Conditional GO for evaluation, NO-GO for automated integration.**

- GO (evaluation only): pin `cd835764…`, install out-of-tree, run `analyze` and
  `profile` in a disposable copy; use recorded cases as supplementary evidence
  behind SAIPEN and packaged acceptance.
- NO-GO: `setup`, global npm/cargo installs into agent configs, recording on the
  live profile or with production credentials, or treating `gate` as product
  acceptance.
- WAVE B is complete; adoption of its workflow for the first pilot is a
  prerequisite decision recorded in WAVE D.
