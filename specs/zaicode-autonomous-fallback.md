# Autonomous model fallback

The shared route resolver admits the two direct DeepSeek endpoints and exact model
identities configured as free by the operator's worker router. A saved preference
only restricts order. A model name, custom alias, local router or unverified combo
never grants automatic execution. Re-evaluate the current view, tool and task
capabilities, provider circuit and route health at each dispatch. Chat and jobs
hold independently if no eligible model remains. Preserve all manual selections,
saved fallback order and existing 9router combos. Fail a lost session resume
without creating a duplicate session.

The operator's only direct free route is HTTPS api.tokenrouter.com/v1 with
exactly two models, in the operator's order (2026-12-18):
`deepseek/deepseek-v4.1-flash-1214-free` first, `z-ai/glm-5.3-flash-free`
second. Without a saved fallback list DeepSeek is tried before GLM; a saved
list keeps its own order. The paid `z-ai/glm-5.3-flash` and every other name on
that endpoint stay paid. Several provider entries may point at the route. api.runcomputer.id bills (HTTP 402) and was removed by the operator
(2026-12-18): it is never a free route. Provider ID selects its exact registry entry.
No display name or preference can change the endpoint and model check.
For replay with unknown token usage, preserve the previous model's known context
window. A queue session ID alone gives no authority to replay a raw goal command.
Hold that recovery until the original generation can be established.
