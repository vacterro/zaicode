# Compaction context ceiling: a settings choice, never a hidden 200k cap

T-583 / SRC-423. The operator's requirement:

> Add a user-facing ZAICODE setting for the compaction context ceiling so a
> model's real context window is not silently capped at 200k.

Before this rule, ZAICODE treated `200_000` as the product default: a 1M-token
model was planned, microcompacted and auto-compacted as if its window were
200k, with no visible setting and no diagnostic saying so. The defect class is
**a hidden product constant overruling provider metadata**. The replacement law
is: the model's own configured window is authoritative; a 200k plan is only
what the operator explicitly picks as an economy preset.

## Decision values

| Setting value | Meaning | Core result |
|---|---|---|
| unset | follow the model's own configured window | no ZAICODE ceiling |
| `0` | same, stated explicitly (survives restarts and settings round-trips) | no ZAICODE ceiling |
| `32000 … 10000000` | explicit economy ceiling | `min(model window, ceiling)` |
| anything else | refused at the settings boundary; a stray env value is ignored | model window, diagnostic |

The ceiling can only **lower** a model window. A 400k preset on a 1M model
plans 400k; the same preset on a 128k model still plans 128k. The ceiling can
never raise a model above its provider-reported capacity.

## Owners and flow (one owner per fact)

```
Settings → ZAICODE → Context & compaction        packages/ui/src/settings/ZaicodeContextSettings.tsx
        writes AppSettings.compactContextCeilingTokens
                    │
                    ▼
App settings validation                           packages/shared/src/validationAppSettings.ts
        compactContextCeilingTokens: 0 | 32000..10000000 (optional)
                    │
                    ▼
Host reads the setting at every agent spawn        packages/services/src/node.ts
        buildZaicodeCompactContextSpawnEnv(...) → ZAICODE_COMPACT_CONTEXT_TOKENS
                    │
                    ▼
Core resolves the ceiling with its reason          apps/zcode-cli/packages/core/src/compact/zaicode-context-ceiling.ts
        unset / 0 / invalid / below-min → no ceiling (model window) + source
                    │
                    ▼
Core builds the planning window                    apps/zcode-cli/packages/core/src/runtime/methods/compact-policy-config.ts
        min(runtime window, model window) then min(..., ceiling)
        contextWindowSource: runtime_config | model_metadata | explicit_ceiling | fallback_default
                    │
                    ▼
Auto-compact decision + logs                       packages/core/src/compact/policy.ts, compact-log-context.ts
        threshold from the effective window; zaicodeCeilingTokens + source logged
```

- **The UI never impersonates the policy**: it only writes an `AppSettings`
  value and renders the current choice. The agent process owns behaviour.
- **The setting is read at spawn**, so a change applies to the next agent
  process; the settings copy says so instead of pretending to be live.
- **Unset is not `0` in the child environment**: unset passes nothing (a shell
  `ZAICODE_COMPACT_CONTEXT_TOKENS` may still be inherited as a power-user
  override), while an explicit `0` is passed as `"0"` so a restart cannot
  resurrect a hidden default.

## Diagnostics are part of the contract

Every auto-compact decision reports:

- `contextWindow` and `contextWindowSource` — which number was planned against
  and which fact won the `min()`;
- `zaicodeCeilingTokens` and `zaicodeCeilingSource` — the ceiling in force, or
  `unset_model_window` / `explicit_model_window` / `invalid_value` /
  `below_minimum` / `not_zaicode_mode` with a human-readable detail.

`fallback_default` is the honest label for missing model metadata: the policy
still plans against the documented 200k safe fallback so an unknown model is
never treated as a 1M model, but the decision no longer pretends that number
came from the provider.

## Acceptance scenarios

1. A 1M-token model with no ceiling is **not** compacted at 200k; it compacts
   near 1M minus reserves.
2. The 200k preset compacts at the 200k-derived threshold; on a smaller model
   it does not raise the window.
3. `0` (Model window) restores the model window across a settings round-trip
   and an agent restart.
4. Invalid or below-minimum ceiling values degrade to the model window with a
   diagnostic, never to 200k.
5. Runtime compaction config and provider metadata resolve by `min()`, and a
   non-positive window is invalid metadata, not a zero-token plan.
6. A missing model window keeps the documented 200k fallback labeled
   `fallback_default`.
7. Settings UI: preset selection and a custom thousands value write
   `compactContextCeilingTokens` through `useSettings().update`; values below
   32k or above 10M are refused with a message instead of being stored.

## Recorded limitation (not solved by this ticket)

`packages/services/src/model-provider/legacyModelProviderSerialized.ts` still
stamps `MODEL_PROVIDER_NEW_MODEL_CONTEXT_WINDOW = 200_000` on a newly added
model entry whose provider metadata carries no `contextWindow`. That value is a
provider-config default, not the ZAICODE ceiling, so this rule cannot raise it
(the ceiling only lowers). Fixing that default requires real provider metadata
capture and refresh; replacing it with another hardcode would be worse. Until
then, the core labels genuine metadata absence as `fallback_default`, and a
provider-config default arrives as `model_metadata` with the value it actually
configured.
