# Audit handoff delivery (T-430 / SRC-320)

An A3 Quick3 campaign produces a complete audit as a Markdown document. Wave 3
makes that document arrive in the audited project, where SAIPEN — not this
application — owns it. The deliverable is a file: ZAICODE is a producer and an
optional execution host, never the owner of the audit's meaning, its remediation
authorization, or its lifecycle.

The receiving contract belongs to SAIPEN (`saipen/SOURCES.md`,
`SOURCE-AUDIT-ENQUEUE-01`). This document records how ZAICODE satisfies it, and
states the same contract generically so AUDAPACK, a standalone script, another
agent harness or a future A3 controller can hand an audit to the same inbox
without going through this application.

## Producer contract, harness-independent

Every producer does exactly three things:

1. **Produce bytes.** One Markdown document that is the entire audit: the
   findings with their evidence and locators, proposed repairs, required
   verification, and whatever provenance the producer can honestly state. It
   must be readable with no application running — not a path, a link, a JSON
   reference or a pointer into a local session store.
2. **Name a stable operation id.** A string matching
   `[A-Za-z0-9][A-Za-z0-9_.-]*` (≤128 bytes) that identifies *this publication
   attempt's identity*, derived from immutable inputs: the audit iteration, not
   the wall clock. Retrying the same publication must reuse it. A materially
   different audit must use a different one.
3. **Call the public producer writer.**

```
saipen audit enqueue --producer NAME --operation-id ID [--item-id ID] \
  (--file PATH | --text TEXT) [--json] [--project-root DIR]
```

The producer never names a destination path and never computes a layer number.
SAIPEN allocates `audit/N.md` from its own allocator, which only counts up, and
returns the committed layer:

```json
{"ok": true, "code": "AUDIT_ENQUEUED", "layer": 1, "rel": "audit/1.md",
 "sha256": "…", "producer": "…", "producer_operation_id": "…",
 "producer_item_id": "…", "created_at": "…", "idempotent": false, "present": true}
```

`--file` is mandatory for real reports. Windows caps a command line at 32767
characters, so `--text` cannot carry an audit that contains real findings;
ZAICODE stages the body in its own audit store and passes the path.

### Retry and idempotency rules (SAIPEN's, not optional)

- The same `producer_operation_id` with the **same bytes** returns the already
  committed layer with `idempotent: true` and allocates nothing.
- The same operation id with **different bytes** is **refused** (`CONFLICT`:
  "a retry cannot change the audit body"). This is deliberate: the operation id
  is what makes a retry safe, so working around the refusal — minting a new id —
  is how one audit becomes two layers. The fix is to make the body a pure
  function of frozen inputs, not to change the id.
- An oversized body must produce an explicit, recoverable failure. Never
  truncate findings to fit.

### What the envelope may say

A layer may open with one optional block:

```
<!-- saipen-audit-envelope
audit_schema: 1
producer: zaicode_a3
producer_version: 1
producer_item_id: …
created_at: …
observed_project: …
-->
```

SAIPEN parses it without rewriting a byte, so the digest the producer computed
is the digest the consumer sees. Every field is a **claim**: `maintainer_verdict`
is forced to `PENDING`, no routing or priority decision consults it, and no code
path branches on which producer sent an audit. The envelope carries no
credential, no authorization and no operator verdict, and it never grants one.

### Inbox rules a producer must not violate

- `<project-root>/audit/` is an **inbox**, not an archive. SAIPEN may delete a
  layer once its own generation is proven captured and closed. Immutable master
  reports and iteration history live in the producer's own storage, never in
  unsupported subdirectories of `audit/`, never as sidecars.
- An admitted layer is never modified in place. A new audit iteration is a new
  immutable generation.
- Do not write into `.saipen/intake/` internals. `audit enqueue` is the only
  producer writer; receipts, bindings and allocator state belong to SAIPEN.
- A project's `audit/` may be Git-ignored. Copying the project to another machine
  does not carry the handoff unless the directory is copied explicitly.

## ZAICODE's implementation

`packages/shared/src/zaicode-audit-delivery.ts` is the whole pure surface:
envelope rendering, body assembly, operation/item identity, the failure
classifier, backoff, and the strict "is this really committed" proof.
`packages/services/src/zaicode/zaicodeAuditService.ts` calls it at the existing
combined-artifact boundary (`publishCombined`), after all three waves validate
and the combined file is synthesized — there is no second synthesis path.

Identity: `producer: zaicode_a3`, operation id `a3-<campaignId>-<runId>`, item id
`a3-<campaignId>-<sourceIdentity>`. A restart, a retry or a re-entered
completion boundary asks for the same operation, so SAIPEN returns the layer it
already owns. A re-audit is a new campaign and run, hence a new generation.

Durability: the publication intent (operation id, body digest, wave digests,
attempt count) is persisted **before** the launcher call; the delivery receipt
(state, layer, `layerSha256`, `rel`, `idempotent`) is persisted **after** the
answer is verified against the staged body digest. A crash in between leaves a
`pending` intent that `reconcileAll` retries with the same operation id on the
next tick. `delivered` is claimed only when SAIPEN answered `AUDIT_ENQUEUED`
with `present: true` and a matching digest.

The body is a pure function of campaign state: the header's timestamp is
`campaign.combined.synthesizedAt`, not "now". See `OPERATION_CONFLICT` in the
classifier — it is terminal and never retried, because a different body under
the same operation is a bug to fix at the source.

Ownership: `remediationOwner` is `SAIPEN_OWNED` when the campaign policy is
`FIX_WITH_SAIPEN`, `REPORTS_ONLY` otherwise. Once delivered, this application
refuses to start its own implementer: `fixWithSaipen` refuses, the smart gate
returns "waiting", and the autopilot records the iteration as
`REMEDIATION_DELEGATED` (outcome `findings`, no failure) and parks. Nothing
transfers authority by prose; the owner policy is the operator's earlier choice.

```mermaid
sequenceDiagram
    participant A3 as ZAICODE A3
    participant Store as Campaign store
    participant S as saipen audit enqueue
    participant Inbox as <project>/audit/
    A3->>A3: waves complete + validate, combined synthesized
    A3->>Store: persist intent (op id, body sha, attempts)
    A3->>S: enqueue --file <staged body> --operation-id <op>
    S->>Inbox: allocate audit/N.md, place exact bytes
    S-->>A3: {layer, rel, sha256, idempotent, present}
    A3->>Store: persist delivery receipt (delivered, layer, rel)
    Note over A3,Store: crash before receipt → next tick retries same op
```
