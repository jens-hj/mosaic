import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { browser, live, unavailable } from "./browser.mjs";
import { native } from "./lanes.mjs";
import { build, cli, fail, home, json, options, report, save, verify, resolve } from "./build.mjs";
import { readCard, timingMetric } from "./card.mjs";
import { workloads } from "./workloads.mjs";
import { quiet } from "./quiet.mjs";
import { calibrate, decide, filter, order, pairs } from "./stats.mjs";

async function launch(lane, items, b, dir) {
    async function run(ctx) {
        const values = {};
        for (const { w } of items) {
            const once = () => (ctx ? live(ctx, b.root, w) : native(b.root, lane, w, dir));
            await once();
            const samples = [];
            for (let i = 0; i < 3; i++) samples.push(await once());
            const metric = timingMetric(lane),
                total = samples.reduce((n, r) => n + r[metric], 0);
            assert(
                samples.every((s) => Number.isFinite(s[metric]) && s[metric] > 0 && s.adapter === samples[0].adapter),
                "invalid sample",
            );
            values[w.id] = {
                total,
                adapter: samples[0].adapter,
                metric,
                samples: samples.map((s) => s[metric]),
                browser: ctx?.info,
            };
        }
        return values;
    }
    return lane === "native-gpu" ? run(null) : browser(lane, run);
}
export async function paired(n, seed, meter, launch, rows) {
    const schedule = order(n, seed);
    const pair = async (sequence) => {
        const before = meter.snapshot(),
            row = { sequence, before };
        rows.push(row);
        row.monitor = [];
        const monitor = setInterval(() => row.monitor.push(meter.snapshot()), 5000);
        try {
            for (const side of sequence) row[side] = await launch(side);
        } finally {
            clearInterval(monitor);
        }
        row.after = meter.snapshot();
        row.load = meter.load(before, row.after);
        row.flagged = before.claimed || row.after.claimed || row.monitor.some((s) => s.claimed) || row.load > 0.1;
    };
    for (const sequence of schedule) await pair(sequence);
    const retry = rows.filter((r) => r.flagged);
    assert(retry.length <= n / 4, "more than 25% foreign load");
    for (const row of retry) await pair(row.sequence);
    return filter(rows, n);
}
async function main() {
    const opts = options("calibrate reference cycle lane"),
        pilot = opts.calibrate,
        ref = opts.reference;
    assert(!(pilot && ref));
    if (pilot || ref) assert(opts.lane && !opts.args.length, "expected --lane L --cycle C");
    else assert(!opts.lane && !opts.cycle);
    const { c, head } = pilot || ref ? { head: resolve(pilot || ref) } : readCard(opts.args);
    const cycle = c?.cycle ?? opts.cycle,
        base = ref ? json("perf/ratchet.json").timing_reference.sha : (c?.base ?? head);
    await report(pilot ? "calibrate" : ref ? "reference" : "compare", cycle, async (data) => {
        const primary = c?.claim === "timing" ? c.primary : null;
        const lanes = c
            ? [...new Set([...c.guards.map((g) => g.split(":")[0]), ...(primary ? [primary.lane] : [])])]
            : [opts.lane];
        if (
            c?.files.some(
                (f) =>
                    f.endsWith(".wgsl") ||
                    (/web\/mosaic_web(gl)?\.js/.test(f) &&
                        /(?:fn |@fragment|@vertex|void main|precision |vec[234][f<(])/.test(
                            execFileSync("git", ["diff", "-U0", base, head, "--", f], { encoding: "utf8" }),
                        )),
            )
        )
            throw unavailable("shader card needs qualified device GPU timing; pass attribution cannot decide it");
        const plans = [];
        for (const lane of lanes) {
            assert(["webgpu", "webgl2", "native-gpu"].includes(lane), "not a timing lane");
            const path = home + "/" + cycle + "/" + lane + ".json";
            const items = workloads
                .filter((w) => w.lanes.includes(lane) && /^(landing|app)\//.test(w.id))
                .map((w) => ({ lane, w }));
            const calibration = pilot ? null : json(path);
            if (pilot) assert(!existsSync(path), "cycle already calibrated");
            else assert.equal(calibration.sha, ref ? head : base, "wrong calibration base");
            const plan = { lane, items, path, metrics: {}, rows: [], seed: randomInt(1, 2 ** 32) };
            for (const { w } of items) {
                const key = lane + ":" + w.id,
                    isPrimary = primary?.lane === lane && primary.workload === w.id;
                if (c && !isPrimary && !c.guards.includes(key)) continue;
                let metric = pilot ? { n: 8 } : calibration.metrics[w.id];
                if (isPrimary) {
                    const n = pairs(metric.s_up, -Math.log(primary.predicted), 0.025);
                    if (!n) throw unavailable("unreachable target " + key);
                    metric = { ...metric, n, primary: true };
                }
                if (!metric.n && c?.claim === "timing") throw fail("unavailable guard " + key);
                plan.metrics[w.id] = metric;
            }
            plans.push(plan);
        }
        const n = Math.max(...plans.flatMap((p) => Object.values(p.metrics).map((m) => m.n ?? 0)));
        data.pairs = n;
        data.results = plans;
        if (!n) {
            data.verdict = "unavailable";
            return console.log("unavailable guards: timing effect unknown");
        }
        const items = plans.flatMap((p) => p.items);
        const a = build(base, items, data),
            b = build(head, items, data);
        if (pilot) data.reproducible = a.digest === b.digest;
        let rejected = false;
        await quiet(data, async (meter) => {
            for (const plan of plans) {
                const { lane, items, rows, metrics } = plan;
                const clean = await paired(
                    n,
                    plan.seed,
                    meter,
                    (side) => launch(lane, items, side === "A" ? a : b, data.dir),
                    rows,
                );
                plan.outcomes = {};
                for (const [id, m] of Object.entries(metrics)) {
                    const samples = (rs) =>
                        rs.map((r) => {
                            assert.equal(r.A[id].adapter, r.B[id].adapter);
                            return { a: r.A[id].total, b: r.B[id].total };
                        });
                    const result = !m.n
                        ? { verdict: "unavailable" }
                        : pilot
                          ? calibrate(samples(clean), items.length)
                          : { ...decide(samples(clean), m), including_flagged: decide(samples(rows.slice(0, n)), m) };
                    plan.outcomes[id] = result;
                    console.log(lane, id, result);
                    if (
                        c &&
                        (["harm", "not-shown"].includes(result.verdict) ||
                            (c.claim === "timing" && result.verdict === "unresolved"))
                    )
                        rejected = true;
                }
                verify(a);
                verify(b);
                if (pilot) save(plan.path, { sha: base, metrics: plan.outcomes, report: data.dir });
            }
        });
        if (rejected) throw fail("timing rejected");
    });
}
if (import.meta.main) cli(main);
