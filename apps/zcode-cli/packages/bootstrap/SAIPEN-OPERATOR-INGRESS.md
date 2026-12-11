# The ZAICODE operator ingress (T-415)

A `cc` typed by the operator and a `cc` produced by the model are the same
bytes. SAIPEN does not take the word of whoever forwards them: the engine
digests the operator's own text and looks for a host ingress envelope that
carries the SAME digest AND a broker-sealed `operator_origin`. A model can
write a file, a transcript or an envelope — it can produce a matching digest —
but it cannot produce a sealed origin, because the broker mints one only for an
event it proved came from the registered host application.

This file is the cross-repository contract: what the product does, what the
installed SAIPEN host provides, and how the two are proven to fit.

## What the product does (this repository)

1. **Classification** — `zcode-protocol-v4/commands/input-intent.ts` is the only
   place that may classify a submission as `real_user`; a wire-declared
   `real_user` is demoted to `unknown`. `operator-ingress.ts` reads that
   provenance and never the raw wire.
2. **The carrier** — `continue-carrier.ts` writes the operator's verbatim bytes
   to a request-local file and declares it as `SAIPEN_TASK_FILE`, and names the
   delivering session as `SAIPEN_HOST_SESSION`. The carrier proves payload
   fidelity; it is NOT authority.
3. **The envelope** — `operator-ingress.ts` builds
   `{message_id, request_text, request_digest, session_id}` where
   `request_digest = sha256(text.replace(/\r\n/g,"\n").replace(/\r/g,"\n").trim())`
   — the same normalization the engine uses (`pending_ingress.ingress_digest`).
   A digest computed any other way is a digest SAIPEN cannot match.
4. **The delivery** — the envelope travels to the installed SAIPEN ingress hook
   as a `before_tool` event on stdin. The product never mints authority; it
   only carries the operator's bytes to the boundary that can.
5. **The seven states** — `@zcode/shared/zaicode-operator-ingress` names the
   boundaries separately: `operator-authorization-required`,
   `trusted-ingress-unavailable`, `broker-unhealthy`, `runtime-stale`,
   `command-accepted`, `command-admitted`, `command-executed`.

## Installed SAIPEN boundary and remaining work

- The SAIPEN adapter registry now declares
  `extensions/adapters/zaicode/saipen-guard.py` at
  `~/.zcode/hooks/saipen-guard.py`. The hook calls the authority broker and
  `operator_task.admit_host_ingress`; `saipen host doctor` reports the hook
  current on the measured host. Its installed runtime can separately be stale.
- The current hook hardcodes broker action `continue` for every message. It
  must classify an ordinary task as `start` from the operator's exact text.
  A real new `start` must be able to renew a bounded goal in the same
  authenticated admission; a model command and queued replay must not.
- **T-749 / MODE2-38:** ordinary and mid-turn `sendText` now reach the same
  hook. `v4-bridge.ts` publishes a Host-owned carrier
  (`.saipen/cache/operator-task/<message-id>/operator-task.txt`, the exact
  normalized bytes) and seals the same bytes as a host ingress whose
  `file_path` names that carrier. The provider-facing mid-turn reminder names
  the runnable route (`saipen start --file "<path>"`); a refusal from the
  engine also carries it. **No agent may reconstruct, translate or paraphrase
  the operator's text to satisfy a digest.**
- Only proven `real_user` + `humanAuthored` text may be sealed, and a
  runtime-generated goal continuation (`Continue working toward the active
  session goal.` / `<untrusted_objective>`) is refused even if an upstream
  producer mislabels it: sealing one produced the 2026-12-06 incident's bogus
  declared digest `76ab5a3f…`, which then blocked every real `saipen start`.
- Message identity is the canonical queue item id, not a turn id. Editing a
  pending item replaces the carrier bytes and re-seals the new revision;
  cancelling removes the carrier, so a cancelled message can never authorize a
  later registration. Each message has its own path, so a previous task's
  ingress cannot bind a newer message.

## The answer the hook must give the product

| field | meaning |
| --- | --- |
| `ok` | `true` when the envelope was admitted by the engine |
| `code` | the engine's own refusal code (`*RUNTIME_STALE`, `*HOOK_STALE`, …) |
| `detail` | the refusal in the operator's words, shown verbatim |
| `ingress_id` | the id the engine recorded |
| `sealed` | the broker sealed an operator origin for this event |

The product reads `code` into the state vocabulary
(`operatorIngressStateForCode`), and a missing hook is
`trusted-ingress-unavailable` — the command still runs, it simply carries no
operator authority, and the operator is told so.

`ok: true` alone is NOT an admission. The hook answers `ok` both when the
broker sealed an operator origin and when it only wrote the envelope, so the
product requires `sealed: true` (or a present `operator_origin`) before it
reports `command-admitted`; an unsealed answer is
`operator-authorization-required`, and the follow-up turn states that the
continuation carries no operator authority.

Codes are read by CLASS, not by sentence. A refusal that proves something
about the event — replay, expiry, binding mismatch, forgery, unregistered
host, digest or session mismatch — is the broker answering "no", and maps to
`operator-authorization-required`. A code saying no trusted boundary exists
(`PROJECT_UNBOUND`, `HOOK_UNOBSERVABLE`, `HOST_AUTHORITY_UNAVAILABLE`) maps to
`trusted-ingress-unavailable`. Only an unreachable or faulty service
(`BROKER_UNREACHABLE`, `BROKER_BAD_REQUEST`, `ENGINE_UNREACHABLE`) is
`broker-unhealthy`. Telling the operator to restart a service that just
answered with a refusal is the regression this rule prevents.

## Digest refusals: the bounded route (T-749)

When the engine refuses `INGRESS_TASK_MISMATCH`, the answer is not a puzzle:

1. If `canonical_next_command` is non-null, run exactly that
   (`saipen start --file "<path>"`). It carries the Host's exact bytes.
2. If `operator_text_reachable` is false, the original payload genuinely is not
   reachable from this session. Report that exact boundary and stop. The
   pending task keeps its identity; do not search rollouts or session storage
   for "the right bytes", do not generate variants, and do not repeat the same
   refused command.
3. Never treat a provider system-reminder as the authoritative original bytes.
   It is a presentation; the carrier is the transport.

## How the two are proven to fit

`apps/zcode-cli/packages/bootstrap/test/zaicodeT415OperatorIngress.test.ts`
builds the envelope and the carrier with the product's own code and lets the
REAL engine answer through `test/saipen-operator-ingress-fixture.py` (the
fixture supplies a disposable native identity to the real broker kernel):

- the operator's own `cc` → `operator_carrier`, `user_explicit: true`,
  `reset_bounded_authority: true`, and `fresh_cc_provenance` finds it;
- a model-issued envelope (no sealed origin) → `model_supplied`, no authority;
- a forged origin → `HOST_PROVENANCE_UNAVAILABLE`, the envelope is not consumed;
- another session's envelope → `HOST_PROVENANCE_UNAVAILABLE` (the replay hole).

## The deployment gate

The TypeScript source patch is not the running CLI bundle. Build and validate
the bundle, then use native host acceptance on that exact artifact. The
installed SAIPEN runtime generation must be current; a current hook file alone
does not prove that.

## Restart and ordinary-task recovery contract

The operator must not have to type `cc` solely to repair a lost ingress hook.
The source of the installed hook is the host user's `.zcode/hooks` directory:
an existing `SAIPEN_INGRESS_HOOK` path wins, otherwise the resolver checks the
real user home (`HOME`, then `USERPROFILE`, then `homedir()`). `ZAICODE_HOME`
is the isolated product profile and is not a hook installation root. A source
edit without the same change in the running CLI bundle is not a deployed fix.

An ordinary task submission needs the same authenticated origin as a recognized
continuation. The native input admission owner classifies `real_user`; the
host carries its exact text, command id and delivering session to the SAIPEN
hook before the model can invoke `saipen start`. The broker alone seals origin;
the model, a restored transcript and an automatic continuation cannot do so.
The host never changes the text or calls `cc` on the operator's behalf.

```text
user send → native input admission → SAIPEN hook → broker-sealed origin
          → one Core turn/queue owner → model start → Source receipt
restart  → restore queue owner and original proof → resume the same input
```

The Core `CommandInbox` owns accepted and queued input. The SAIPEN broker owns
the ingress record; the host does not keep a second accepted queue. Delivery
identity is `(message id, session id, request digest)`. Duplicate delivery in
one session is idempotent. A queued input restored into another session must
retain proof of its original operator event through a verified replay path; it
must not mint a fresh operator event or reset the safety valve merely because
the app restarted. A genuinely new, broker-sealed operator task may authorize
the bounded goal to continue as part of that same admission; a model task or
restored queued task may not. Desktop live delivery and mobile replayable delivery use
the same input owner and preserve their distinct stream behavior.

If the hook or broker is unavailable, the host must report that exact boundary
and retry a supported local repair before allowing a SAIPEN-governed turn to
claim operator authority. It may keep the task durably pending; it must not
quietly downgrade a real user task to `model_supplied` and then ask the user
for a manual command. A bounded legacy goal without authenticated original
authority cannot be upgraded by a replayed or model-issued `cc`.
