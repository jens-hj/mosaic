# Mosaic performance harness

Use the [cycle skill](../../.agents/skills/mosaic-perf-cycle/SKILL.md) for a decision. A trace alone cannot accept a card. Run on Linux inside the pinned shell. Use a fresh cycle slug for each decision.

```sh
nix develop
export BLOOD_DB=/tmp/mosaic-blood/my-checkout-db
base=$(git rev-parse HEAD)
cycle=2027-01-09-example
just perf-ratchet --check
just perf-oracle --self-check "$base" --cycle "$cycle"
just perf-trace "$base" --lane web-node --workload landing/slider-drag --cycle "$cycle"
just perf-compare --calibrate "$base" --lane webgpu --cycle "$cycle"
just perf-compare --reference "$base" --lane webgpu --cycle "$cycle"
just perf-oracle card.json HEAD
just perf-compare card.json HEAD
just perf-ratchet --tighten
just perf-ratchet --audit main
```

Trace and self-check accept optional `--lane` and `--workload` filters. Omit both for the inventory. Self-check exports the commit twice, reports digest reproducibility and runs independent processes. A mismatch invalidates reuse after rebasing. Card commands compare committed trees, require a clean, identical harness and check the changed paths. Reports live in fresh directories under `/tmp/mosaic-blood/perf/<cycle>/runs/`. Builds live in `builds/<sha>/tree-*` beside their private Blood databases. Keep the report and its SHA-256 in `~/.local/state/mosaic-perf/<cycle>/` before cleaning up the directories named by the report. The ratchet reads staged site files and prints to stdout. Exit status 0 means success, 1 rejection, 2 invalid run or arguments and 3 unavailable. A review result still requires human inspection.

Set `MOSAIC_PERF_BRAVE`, `MOSAIC_PERF_CHROMIUM` and optionally `MOSAIC_PERF_ZEN` to executables outside PATH. GPU lanes require a successful workstation GPU claim check and RADV. Override the ICD with `MOSAIC_PERF_RADV`. Set `MOSAIC_PERF_WESTON` if Weston is outside PATH. Zen runs on its private, headless Wayland display. Put Linux `perf` on PATH for a separate Blood line profile. No browser downloads or npm install. The Node fake uses the test DOM and synthetic fonts. Its text widths, tile counts, upload sizes and layout can differ from a browser. Only compare within one lane. Native uses llvmpipe or RADV and the existing RGB headless dump. Input advances with presents. Idle uses a private Xvfb with the real clock for 3 s of startup and 10 s of observation.

## Card

This example illustrates the shape. Replace its base with the committed harness SHA and its measurements with the report.

```json
{
  "schema": 1,
  "cycle": "2027-01-09-example",
  "id": "h1",
  "title": "Example only: skip clean siblings in leaf layout",
  "base": "d695138131bbae5d9237ef51b68faa223416e24f",
  "claim": "counter",
  "primary": { "lane": "core", "workload": "core/layout-leaf", "metric": "instructions", "now": 1000000, "predicted": 700000 },
  "cause": ["packages/mosaic_layout/layout.blood:1"],
  "replacement_cost": "one generation compare per sibling",
  "lanes": ["core", "native", "webgpu"],
  "workloads": ["core/layout-leaf", "core/layout-full", "app/editor-type", "landing/scroll"],
  "visual": "strict",
  "mechanism": null,
  "allowed_changes": {},
  "guards": ["webgpu:landing/scroll"],
  "invalidation": ["style change", "intrinsic size change", "viewport resize"],
  "risk": "escalated",
  "files": ["packages/mosaic_layout/layout.blood", "packages/mosaic_layout/layout_tests.blood"],
  "stop_when": "instructions fall less than 15%"
}
```

For a `timing` claim, `now` is `null` and `predicted` is the target ratio. `allowed_changes` maps `<lane>:<workload>:<counter>` to a maximum total, or to the exact total for `presents`. `guards` has one to three entries on lanes that can time. `lsb` needs `mechanism` and `risk: "escalated"`. The commands reject a card that breaks these rules or omits a lane the skill requires for its `files`.


The CLI also accepts `optical` as an alias for `lsb`. List at least one proof scene for an optical change. Strict compares every tick with the base. Optical compares base and head with each other and the fixed anchor. Alpha is exact. A channel delta over one or a 3:1 directional imbalance affecting over 1% of the image fails. Other differences require review of the signed histogram and amplified PPM. Both proof scenes run at 1×, 2× and 3× in optical mode. A frame without a draw keeps the last image. Live smoke uses trusted DevTools input on the production page.

## Reading the evidence

`workloads.mjs` defines the six landing scenarios, glass and text proofs, three native applications and six Blood workloads. Add a fixture in its own reviewed commit before a card needs additional coverage. The Node digest covers the trace, viewport, fixture route, DOM and recorder. The GPU recorder counts submitted render passes, draw calls, copies, buffer and texture writes, peak allocated texture storage and load/store attachment bytes. A page reload is a load of a canvas-sized offscreen target. Its view and call site distinguish reopens from actual captures. `captures` counts uncached compositor snaps, `tiles` counts submitted quad instances, `abi_cmds` counts decoded commands, `layout_settles` counts extra ticks for unmeasured text, and `wakes` counts frame and timer callbacks including startup. WebGL2 groups work by draw framebuffer and counts a presentation as an implicit submission. Native records call-site offsets. Core uses the instruction, allocation, copy and checksum fields of Blood profile receipts.

A/A calibration uses eight randomized pairs. Blocks of four balance AB and BA. The upper spread estimate is 1.353 times the sample SD of log ratios. Pick the tightest reachable guard of 1.03, 1.05 and 1.10 with 90% power in 8–40 pairs. A biased pilot is invalid. The largest required sample size is fixed before starting. Each timed launch warms up and sums three production runs. The harness pins P cores, takes the timing lock and samples load for five seconds. A foreign load over 10% flags a pair. Replace it once, invalidate above 25% flagged, retain the inclusive interval and never discard on clock changes. Guard decisions use one-sided 95% limits. A primary must have a two-sided 95% upper limit below 1. GPU timestamps give pass attribution only. Shader decisions are unavailable without a qualified timing guard. No energy or phone inferences.

## Ratchet and history

Only `web-node` is held in CI. `--check` is the default. The ceiling file fixes the workload digest, exact presents and a complete map of integer maxima. A lower value prints slack. `--tighten` writes only after the entire check passes. A deliberate relaxation requires an appended JSON line in `perf/history.jsonl`. Use dotted keys, for example `workloads.web-node:landing/idle.max.wakes`, `workloads.web-node:landing/idle.digest`, `anchors.scene/glass` or `timing_reference`. Record an entire removed workload with its entry as `from` and null as `to`. CI runs the base revision’s standalone audit.

Append-only JSON lines. A correction is a new record with `supersedes`. Readers resolve that first.

| `kind` | Fields |
|---|---|
| `card` | `date`, `cycle`, `id`, `title`, `base`, `head`, `builds` (two digests), `claim`, `verdict` (`accepted`, `rejected`, `dropped`), `stage`, `results`, `reviewers`, `lesson`, `reconsider_when`, `supersedes`, `evidence` |
| `cycle` | `date`, `cycle`, `base`, `outcome`, `lesson`, `evidence`. For a cycle without a card. |
| `change` | `date`, `key`, `from`, `to`, `reason` |

- Each entry in `results` has its own `lane`, `workload`, `metric`, values or interval, `verdict` and evidence level: `counter`, `desktop` or `device`. There is no overall level.
- `reconsider_when` is required unless accepted. It names a metric or a fact that can be checked.
- `evidence` is a path and a SHA-256. At the end of a cycle, the reports without images move to `~/.local/state/mosaic-perf/<cycle>/`, because `/tmp` does not last.
- Import earlier rejected ideas only where raw data still exists. Mark the rest `unverified`.


Use `{"path":"...","sha256":"..."}` for evidence, `level` for each result’s evidence level and null for inapplicable card fields. Never edit a historical line.
