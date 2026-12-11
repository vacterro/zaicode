# ZAICODE Wave 2 deterministic packaged end-to-end goal acceptance — T-534

Status: **versioned acceptance fixture** (SRC-381 / T-534; scenario from
SRC-377 Wave 2).

## Why this document exists

T-525 proved the T-524 terminal gate ships in `app.asar` and that the Host retry
settlement channel works, but explicitly did **not** execute the end-to-end leg
"a real goal verification pass produces a durable `complete` status, after which
zero automatic sends happen". T-532 closed that gap for the goal-generation
fence. This fixture is the Wave 2 acceptance contract: one harness that drives a
real finite goal through real command admission, real execution, the product's
own deterministic goal verifier, durable terminal status, Auto Goal and AutoRetry
terminal settlement, stale Host retry delivery, and transport send-count
observation — on the packaged artifact, without a paid vendor credential.

The harness is `packages/desktop/scripts/verify-t534-wave2-goal-acceptance.cjs`
(schema `zaicode-t534-wave2-goal-acceptance/1`). It targets the acceptance build
`packages/desktop/dist-accept-t530` by default and accepts any packaged
executable path.

## What must be true in every run

1. The invariant's code is **in the artifact under test** (Lane A): the CLI
   bundle carries `guard.goalGenerationTerminal` and the fence's exported names;
   the renderer carries `armedOverTerminalGoal` and the tail's settlement
   reason; the main process carries the retry scheduler refusal codes
   (`RETRY_EPISODE_NOT_DUE`, `RETRY_EPISODE_TERMINAL`).
2. A human `/goal` creates a durable goal generation A (active) in
   `session_target`.
3. While A's model turn is held open by the fixture, an automatic `/goal`
   (`auto-goal:` command id, `agent_runtime` provenance) is **admitted and
   queued**, and its durable binding records A/active.
4. A transient Host failure reported while A is **unfinished** is `scheduled`
   durably (`zaicode-host-retry-episodes.json`), and an early claim is refused
   `RETRY_EPISODE_NOT_DUE`.
5. Releasing the fixture lets A's turn finish and the product's own SAIPEN
   verifier settle A `complete` — no verdict is inserted by hand and no model
   writes one (the verifier reads a seeded throw-away board/state memory).
6. Promotion of the queued automatic goal is refused with
   `guard.goalGenerationTerminal`; A's durable row stays byte-identical; the
   queue item stays queued; **zero** further model requests are dispatched.
7. The stale Host retry episode settles terminal and a subsequent claim is
   refused `RETRY_EPISODE_TERMINAL`; the terminal status is durable; zero
   dispatch.
8. A fresh explicit human `/goal` creates generation B, and B's turn actually
   reaches the provider — new human work still dispatches over a completed
   generation.
9. A transient failure of the still-unfinished human work is scheduled and
   becomes claimable once its deadline passes (the fence blocks goal-writes,
   not legitimate retry work).

## What is simulated, recorded exactly

- **Goal verification**: the product's own SAIPEN verifier reads a seeded
  board/STATE/LOG memory in the disposable workspace. Deterministic, no model
  request, no hand-written verdict.
- **Provider**: a loopback OpenAI-SSE fixture owned by the harness; every
  response is a fixed completion. No paid credential exists in the run.
- **Retry terminal settlement**: the documented renderer bridge call
  `settleHostRetryEpisode` (the same call the AutoRetry tail makes); no durable
  file is hand-edited.

## Not executed here

- Lane C (real OS focus change, minimize/restore, background throttling)
  requires a separate authorized Windows desktop.
- Host restart and renderer reload durability legs belong to Wave 6 and their
  own gates.
- "User switches remain ON": the Auto Goal / AutoRetry toggles are renderer
  session state this fixture never flips, so the receipt records only the durable
  boundary it can see — the app settings file and the CLI `v4/queue_state`
  entry — and never claims the operator's toggles survived untouched.

## Build precondition

The artifact under test must carry the gated E2E command seam compiled in;
`window.__testActions` is registered only when the renderer was built with
`VITE_ZCODE_E2E_STORE_BRIDGE=1`. Without it Lane B cannot run at all, so Lane A
asserts the inlined flag in `app.asar` and fails fast with that instruction:

```sh
VITE_ZCODE_E2E_STORE_BRIDGE=1 ZCODE_DESKTOP_DIST_DIR=dist-accept-t530 \
  pnpm bundle:zaicode
```

## Running

```sh
node packages/desktop/scripts/verify-t534-wave2-goal-acceptance.cjs \
  packages/desktop/dist-accept-t530/win-unpacked/ZAICODE.exe \
  --out packages/desktop/.saipen-tmp/t534-wave2
```

Receipts: JSON + Markdown beside the run (`--receipt`, `--report`), both written
even on failure. A default run writes them under
`dist-accept-t530/win-unpacked/t534-wave2-goal-acceptance/`.
