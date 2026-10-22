# The ZAICODE operator ingress (T-415)

A `cc` typed by the operator and a `cc` produced by the model are the same
bytes. SAIPEN does not take the word of whoever forwards them: the engine
digests the operator's own text and looks for a host ingress envelope that
carries the SAME digest AND a broker-sealed `operator_origin`. A model can
write a file, a transcript or an envelope — it can produce a matching digest —
but it cannot produce a sealed origin, because the broker mints one only for an
event it proved came from the registered host application.

This file is the cross-repository contract: what the product does, what SAIPEN
still has to ship, and how the two are proven to fit.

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

## What SAIPEN still has to ship (the blocking obligations)

- **S1 — a ZAICODE ingress hook artifact.** The adapter registry entry for
  `zaicode` declares `hook_install_surface: null` and `hook_artifact: null`, so
  no hook can be installed or proven. The artifact must accept
  `--host zaicode --saipen-root <install root>`, read the event JSON on stdin,
  ask the broker to seal an operator origin for the event, call
  `operator_task.admit_host_ingress(event["host_ingress"], root,
  event_session=event["session_id"])` — the project root is the event's own
  `cwd` — and answer
  `{"ok":true,"ingress_id":…,"sealed":true}` (or `{"ok":false,"code":…,"detail":…}`).
- **S2 — a ZAICODE host image and a signer policy.** `protocol_admission.host_authority`
  lists `host_images` for claude only and `local_minting: UNAVAILABLE`. The
  ZAICODE host image must be registered, with a signer that can sign it, so
  `host_authority_identity.prove_hook_invocation` can prove the installed hook.
- **S3 — a native mint path.** `issue_operator_origin` + `register_operator_worker`
  must be reachable from the installed hook for host `zaicode`. Today only the
  test harness calls them.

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

## How the two are proven to fit

`apps/zcode-cli/packages/bootstrap/test/zaicodeT415OperatorIngress.test.ts`
builds the envelope and the carrier with the product's own code and lets the
REAL engine answer through `test/saipen-operator-ingress-fixture.py` (the
fixture plays the part of the missing hook, with the real broker kernel):

- the operator's own `cc` → `operator_carrier`, `user_explicit: true`,
  `reset_bounded_authority: true`, and `fresh_cc_provenance` finds it;
- a model-issued envelope (no sealed origin) → `model_supplied`, no authority;
- a forged origin → `HOST_PROVENANCE_UNAVAILABLE`, the envelope is not consumed;
- another session's envelope → `HOST_PROVENANCE_UNAVAILABLE` (the replay hole).

## The deployment gate

Nothing in this repository is deployed to an active host by this work. The
integration may be deployed only after SAIPEN's authority service is healthy
(`saipen host doctor` reports it on a stale generation today) and the
integration has been independently validated on that infrastructure.
