# WAVE C — Hotspot profile and first-pilot selection (SRC-559)

Evidence reused from the repository's own measurements (no speculative numbers):

| Candidate | Measured cost | Source of measurement | Boundary quality |
| --- | --- | --- | --- |
| Workspace source identity / file enumeration | 10,339 files: 8.4 s cold, 6.6 s warm, 20.9% of wall with 10,324 digest hits; 400×100 KB 178.4→164.8 ms; 40×2 MB 221.2→147.3 ms | T-717 README "Cost attribution" (existing measurements, same tree) | Strong, but the caller is the SAIPEN audit autopilot (external `_SAIPEN` repo), not a ZAICODE-owned module — poor first-pilot ownership |
| Process-table read (all-CIM vs required properties) | 953 ms vs 773.5 ms median | T-717 README, 8 alternating pairs | Strong: pure snapshot input/output |
| Process resource sampler read | current generation: mean read 386.4–427 ms, 2 distinct snapshots over 14 reads; baseline failed the route entirely | T-717 matrix B10/B11 (`.saipen/evidence/T-717/`) | Strong: coarse snapshot, no per-call FFI storm |
| Monitor sampler / shared cache | median read 7→2 ms after cache work; sampler process 0.080 pp mean machine CPU | T-717 README | Weak for Rust: already cheap after the TS cache fix |
| Tree fingerprint (outer workspace) | 12 m 42.1 s over 786,524 files before T-728 | T-728 evidence | Not a product cost; owned by the installed SAIPEN runtime, not this repo |
| Turn latency / event timing | attributed provider wait vs tool time; ledger covers turns | T-729/T-731/T-741 evidence | Correctness-sensitive; not a first pilot |

## Selected first pilot: process resource sampling

`packages/services/src/process/processResourceSampler.ts` and the Windows
process-table/ownership helpers in `packages/services/src/process/`.

Why this one:

- Measured: a monitor read costs ~386–427 ms in the current generation; the
  underlying all-CIM process-table read is 953 ms vs 773.5 ms with required
  properties only. The operator-visible Resource Manager waits on this.
- Coarse contract: one request returns one snapshot `(pid, ppid, name, cpu,
  working set, generation)` for the roots the Host owns. No trivial FFI calls
  across the boundary.
- Product-owned: the sampler is a ZAICODE service, unlike the SAIPEN source
  identity.
- Preserves the invariants SRC-559 names: PID generation, process-tree
  ownership, machine-normalized CPU/RAM, bounded concurrency, safe cleanup.
- T-715/T-716/T-717 already supply controlled process-tree, stale/PID-reuse and
  packaged acceptance fixtures to reuse.

## WAVE D prerequisites (before any Rust code)

1. Toolchain decision: this machine has Rust 1.97.1 with the GNU host and an MSVC
   toolchain, but **no MSVC linker on PATH** (`cl.exe`/`link.exe` absent;
   `vswhere` absent). A Node N-API addon (napi-rs) needs Visual Studio Build
   Tools (system install), while a sidecar executable can be built with the
   current GNU toolchain but adds process lifecycle/distribution work.
2. Adoption decision: accept the pinned Rust Anything workflow under the WAVE B
   constraints (no `setup`, disposable copy, supplemental gate only).
3. Contract freeze: write the sampler request/response schema and the
   differential oracle (same fixture PIDs → same normalized snapshot fields)
   before the port starts.
4. Rollback: keep the TypeScript sampler behind the existing activation switch;
   the Rust path must be disable-able without restarting persistence.

WAVE D cannot start until the toolchain/adoption decision above is made; this is
the exact operator action recorded in T-745's blocker.
