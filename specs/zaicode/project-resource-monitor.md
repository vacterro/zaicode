# Project Resource Monitor

The desktop SAIHOME card and Resource Manager use one snapshot service owned by Electron main. Only the top frames of registered main windows and the Resource Manager may activate sampling or read snapshots. Web clients have no local machine monitoring capability.

```text
visible consumer → authenticated activation → main sampling session
                                                 ↓
                                                Host
                                                 ↓
consumer ← shared snapshot cache ← Electron metrics and Host samples
```

Activation is scoped to the renderer and is idempotent. Deactivation, navigation, renderer loss and destruction release the renderer's interest. The last consumer leaving cancels the session and clears its cache. A late reply cannot affect a new session. Concurrent readers join the same in-flight sample. Main reuses completed snapshots for the remainder of the 10-second sampling interval. SAIHOME requests samples only while the card is mounted and the document is visible.

Packaged acceptance opens SAIHOME in an isolated profile, verifies positive working-set measurements from the real preload bridge and verifies that the Resource Manager is absent. Closing SAIHOME must release access to the snapshot. A second consumer must reuse the snapshot while both consumers are active.

The Host process manager supplies the workspace identity and the runtime that owns an agent tree. The sampler carries that ownership down verified parent links and classifies MCP, Director inference and shared control plane rows. A process display name carries no ownership. Local fallback keys use the full workspace path with Windows case and separator normalization. Remote workspace identities retain their existing key and local client measurements stay local.

CPU readings use percent of the whole machine. The first delta and discontinuities in process identity are unavailable. Resident working set is reported independently from CPU and is additive across rows, so shared pages may appear more than once.

The renderer keeps one subscription for all visible consumers. The sidebar can display nothing, CPU, CPU and RAM, or CPU, RAM and process count. Sidebar-only mode polls every 20 seconds. Each row selects only its display value and retains its normal position.

History keeps up to an hour of aggregated CPU and working-set points in memory. An idle CPU flag requires uninterrupted known idle or done states and samples above the configured whole-machine CPU threshold. Gaps and unknown states interrupt that observation. The flag identifies a correlation for inspection.
