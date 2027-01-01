---
name: mosaic-perf-cycle
description: Run one measured performance, battery or heat cycle on Mosaic - Blood core, native wgpu, WebGPU, WebGL2 or a real app. Attribute the cost, write one card, implement it, and accept or reject it on exact counters, paired timings and a behaviour and pixel oracle. Use only when the user asks for a Mosaic performance cycle. Not for an ordinary bug fix or feature.
---

# Mosaic performance cycle

Four stages: **A** attribute, **B** card, **C** build, **D** decide. One card at a time. Rejecting everything and recording why is a successful cycle.

- **Commands:** `just perf-trace`, `just perf-oracle`, `just perf-compare`, `just perf-ratchet`. Details: `scripts/perf/README.md`. If `just --list` lacks them, stop and say so. Do not improvise a replacement.
- **Exit codes:** `0` pass, `1` fail, `2` invalid input or run, `3` unavailable or not quiet. Only `0` is a pass.
- **Artifacts:** `/tmp/mosaic-blood/perf/<cycle>/`, where `<cycle>` is `YYYY-MM-DD-<slug>`. Every run gets a new directory. Nothing is overwritten.
- `AGENTS.md` and `.agents/skills/blood/SKILL.md` apply throughout.

## Rules

1. **Nothing looks different.** `strict` is the default: `0/255` against the card's base, on every presented tick. `lsb` allows `≤ 1/255` per channel, only for a rounding mechanism named on the card. Lower resolution, fewer samples or fewer frames during motion are not optimizations.
2. **Nothing behaves differently.** Every input arrives, in order, and ends in the expected state. An equal frame count proves nothing.
3. **Exact counters or calibrated timings decide.** There is no combined score. Each metric passes or fails in its own unit. Fix the metric, guards and sample count before the first run, and report every run.
4. **The harness is frozen.** An implementer never edits `scripts/perf/` or `perf/`. Only the coordinator does, in Stage D, for ceilings and history. Add a missing workload first, as its own reviewed commit, and restart from that base.
5. **A cycle ends with a branch and a report.** Pushing `main`, reverting, deploying and writing to another repository need the user's request.

## Which lanes are required

Pick the rows your change touches before you collect evidence. The card lists the union.

| Change touches | Required lanes |
|---|---|
| `mosaic_core`, `mosaic_layout`, `mosaic_text`, `mosaic_syntax`, `mosaic_widgets`, `mosaic_render` | `core`, `native`, `webgpu` |
| `mosaic_web`, `web/mosaic_host.js`, `mosaic_stream.js`, `mosaic_text.js`, `mosaic_paint.js`, `mosaic_renderer.js`, `mosaic_gpu_contract.js` | `web-node`, `webgpu`, `webgl2` |
| `web/mosaic_web.js` | `web-node`, `webgpu` |
| `web/mosaic_webgl.js` | `webgl2` |
| `mosaic_render_wgpu` | `core`, `native`, `native-gpu` |
| `mosaic_platform`, `mosaic_runtime` | `native`, `native-idle` |
| One app under `examples/` | that app's lanes |

Every card also names at least one real app workload. If a required lane is unavailable, the card cannot be accepted. Say which lane and why.

---

## Stage A: attribute

**Start from** a committed `main` whose CI run for that SHA succeeded. Cancelled, missing or older runs do not count.

1. Read `perf/history.jsonl`, latest record per idea. A rejected idea returns only if its `reconsider_when` is now true.
2. `just perf-oracle --self-check <base> --cycle <cycle>`. The base must match itself in every lane. A difference is a bug to diagnose first, not to retry.
3. `just perf-trace <base> --cycle <cycle>` on all lanes. It prints exact totals per workload, why each GPU pass was opened, GPU time per pass and pipeline on `webgpu`, upload and copy bytes, retained memory, and the hottest JS, WASM and Blood functions.
4. On quiet hardware: `just perf-compare --calibrate <base> --lane <lane> --cycle <cycle>`, then `just perf-compare --reference <base> --lane <lane> --cycle <cycle>`, for `webgpu` and `webgl2`. The second compares `main` with the older build pinned as `timing_reference`, and catches slow creep and regressions that already shipped.
5. Write `attribution.md`. For each lane, list what remains:

| Lane | Workload | Cost (metric, total) | Cause (`file:line`) | Removable part, and why it is legal to remove | What replaces it |
|---|---|---|---|---|---|

Look at all of these before choosing: pass reopens by cause, fragment and shader work, CPU and WASM time, Blood core (reactivity, layout, text, flatten), native `wgpu`, and idle presents.

**Choose** in this order, and say why:
1. A `harm` result against `timing_reference`.
2. Work done when nothing changes: idle presents, wakes, repeated identical work.
3. The largest removable part within one metric. Never add up or rank across different units.

A cost is a candidate only if its cause has a `file:line`, its removable part is counted rather than assumed, and the effect can be measured: an exact counter, or a timing target that calibration says is reachable. A page reload is not evidence of a glass capture. Read the cause.

**Exit:** one candidate, or a report that none qualifies. Both are results.

## Stage B: card

Write `card.json` (schema in `scripts/perf/README.md`):

| Field | Content |
|---|---|
| `claim` | `counter` or `timing` |
| `primary` | One lane, workload and metric, with the value now and the predicted value |
| `cause`, `replacement_cost` | `file:line`, and what the new code costs |
| `lanes`, `workloads` | From the table above, plus every workload the change can reach |
| `visual`, `mechanism` | `strict`, or `lsb` with the operation that rounds differently |
| `allowed_changes` | Any other counter that may rise, with its maximum. Also `presents`, if it changes, with its exact new value. |
| `guards` | One to three `<lane>:<workload>` timings that this change is most likely to slow down |
| `invalidation` | Every event that must discard retained state |
| `risk` | `escalated` if it changes ordering, caching, precision, resource lifetime or more than one renderer. Otherwise `normal`. |
| `files` | Paths the card may edit |
| `stop_when` | The observation that ends the attempt early |

**If `escalated`,** one reviewer from another provider challenges the card before any code. Send the card, raw data paths and base SHA, without your ranking or opinion:

```
Read-only. Base <sha>. Give reasons to reject this card. Mark each finding blocking or note.
A blocking finding needs a file:line or an input sequence that fails, and the test that would catch it.
Check: stale pixels or missed invalidation; draw order and what each glass samples; alpha and rounding;
native, WebGPU and WebGL2 drift; work moved to an unlisted metric; memory; a simpler fix.
State what you could not verify.
```

Close every blocking finding as fixed, covered by a passing test, or disproved with evidence. Record dissent. After two rounds, drop the card or ask the user.

## Stage C: build

One implementer, one branch `perf/<cycle>` from the card's base, its own checkout and its own `BLOOD_DB`.

1. Write the failing test first: the counter, or the invalidation most likely to be missed. Ordinary tests are yours. The frozen harness is not.
2. Make the smallest change that passes, within `files`.
3. Run focused tests and `just perf-oracle <card> <head>`. Commit explicit paths.
4. Stop when `stop_when` is met. If the primary counter moved less than half the predicted amount, the attribution was wrong. Go back to Stage A. Do not tune.

A second card starts from the first card's accepted head, so every comparison has one base and one head.

## Stage D: decide

The coordinator runs this alone. Stop at the first step that rejects the card.

1. `just perf-oracle <card> <head>`: behaviour, pixels, counters and a real-input smoke test.
2. `just perf-compare <card> <head>` on quiet hardware. If it exits `3`, the decision waits. Do not override it, and do not decide without it.
3. One independent reviewer reads the card, the diff and the evidence, with the brief above. For `escalated` cards use another provider. For `lsb`, the reviewer also inspects the amplified difference image and confirms it matches `mechanism`.
4. Update `perf/` and commit it. Raise a ceiling that `allowed_changes` permits by hand, with a `change` record. Then run `just perf-ratchet --tighten` and append the `card` record.
5. The repository gates on that exact commit, each under `taskset -c 2-15 nice -n 19 ionice -c 3`: `nix develop -c just gate`, `nix develop -c just check-portability`, `nix develop -c just smoke-window` (one at a time).

| Result | `counter` claim | `timing` claim |
|---|---|---|
| Oracle `fail`, a failed gate, an open blocking finding, or a weakened test | Reject | Reject |
| Oracle `review` (only possible with `lsb`) | Needs the reviewer's sign-off | Needs the reviewer's sign-off |
| Primary | Must fall | Must be `improved`. `not-shown` is a reject. |
| Another counter rose, or `presents` changed, outside `allowed_changes` | Reject | Reject |
| A timing guard is `harm` | Reject | Reject |
| A timing guard is `unresolved`, or calibration made it `unavailable` | Accept, and report "timing effect unknown" | Reject |
| The run is `invalid` | Fix the named cause, then run once more | Same |

A `clear` guard can still be slightly slower. Report its interval. Never rerun because you dislike a valid result.

**Then**, accepted or not:
- A rejected card leaves only its `card` record in `perf/history.jsonl`, not its code. If a gate rejects it, correct the record. Without a candidate, append a `cycle` record.
- Report the result, every run, both intervals and counters, the evidence level, unavailable lanes, and what is unverified. Every number must come from a report file.
- Remove only the checkouts and databases this cycle created.

### If the user asked to land or ship

- **`main` moved:** rebase and rebuild both sides. If both build digests match the reports, the evidence stands. Otherwise repeat steps 1, 2 and 4. The gates always run on the exact commit that lands.
- **Land:** push, then wait for a successful CI run of that exact SHA.
- **Ship:** only if the staged `build/site` differs from what is live. Run `scripts/deploy-site-k8s.sh`, leave unrelated GitOps changes alone, and verify the served files and both renderers.

---

## What you may claim

| Evidence | Say | Never say |
|---|---|---|
| Exact counters | "`passes` 2157 → 1313 on `web-node` `landing/slider-drag`" | faster, cooler, less battery |
| Paired timings | "main-thread CPU 0.88 [0.84, 0.92] on <browser, GPU, viewport>" | anything about a phone |
| A named device | "120 Hz for 5 min on <device, OS, browser>" | the same for other devices |

Say "at least X% faster" only if the whole interval is beyond X. `logical_attachment_bytes` counts requested work, not measured bandwidth. Ask the user for a device run when the goal is a phone, or when a change lowers shader precision. Battery claims need an energy measurement.

## Models

Owner's defaults: `claude-opus-5-6`, `gpt-6.3-astra` or `gemini-4-neon` for any role. Never `claude-opus-5-5`. `claude-fable-5-2` only for a specific advantage or on request. Check that another provider is available before Stage B. If none is, ask the user. Name any substitution.
