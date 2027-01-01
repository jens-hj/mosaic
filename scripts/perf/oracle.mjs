import { zenSmoke } from "./browser.mjs";
import { mkdirSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { build, cli, fail, json, options, report, selection, verify } from "./build.mjs";
import { collect, coreNoise, smoke } from "./lanes.mjs";
import { readCard } from "./card.mjs";
import { pixels, counters, idleCounters } from "./pixels.mjs";
import { lanes } from "./workloads.mjs";

cli(async () => {
    const opts = options("self-check cycle lane workload"),
        self = opts["self-check"];
    if (self ? opts.args.length : opts.cycle || opts.lane || opts.workload) throw Error("filters only for self-check");
    const { c, items, head } = self ? { items: selection(opts, lanes), head: self } : readCard(opts.args);
    await report("oracle", c?.cycle ?? opts.cycle, async (data) => {
        const a = build(c?.base ?? self, items, data),
            b = build(head, items, data);
        data.reproducible = self ? a.digest === b.digest : null;
        const mode = c?.visual ?? "strict",
            anchors = json("perf/ratchet.json").anchors,
            cache = new Map();
        const images = data.dir + "/images";
        mkdirSync(images);
        let review = false;
        for (const { lane, w } of items) {
            const visual = !["core", "native-idle", "web-node"].includes(lane);
            const scales = visual && mode !== "strict" && w.id.startsWith("scene/") ? [1, 2, 3] : [w.viewport[2]];
            for (const scale of scales) {
                const item = { lane, w: { ...w, viewport: [...w.viewport.slice(0, 2), scale] } };
                const pair = lane + ":" + w.id,
                    row = { pair, scale, diffs: [] };
                data.results.push(row);
                const run = (build) => collect(build, item, data.dir, false, visual ? images : null);
                const left = (row.base = await run(a)),
                    right = (row.head = await run(b));
                for (const field of ["adapter", "route", "state", "pending", "checksum"])
                    if (!isDeepStrictEqual(left[field], right[field])) throw fail(pair + " " + field + " mismatch");
                if (visual) {
                    pixels(left.states, right.states, mode, images, row.diffs);
                    if (mode !== "strict") {
                        const ref = anchors[w.id].sha;
                        if (!cache.has(ref)) cache.set(ref, build(ref, items, data));
                        const anchor = (row.anchor = await run(cache.get(ref)));
                        pixels(anchor.states, left.states, mode, images, row.diffs);
                        pixels(anchor.states, right.states, mode, images, row.diffs);
                    }
                    review ||= row.diffs.length > 0;
                }
                let noise = {};
                if (lane === "core") {
                    const repeat = (row.repeat = await run(a));
                    noise = row.noise = coreNoise(left, repeat);
                }
                if (lane === "native-idle") idleCounters(left, right, pair, c);
                else {
                    counters(left.totals, right.totals, pair, c, noise);
                    if (self) counters(right.totals, left.totals, pair, c, noise);
                }
                console.log(pair, scale, "checked");
            }
        }
        for (const lane of ["webgpu", "webgl2"].filter((l) => items.some((i) => i.lane === l))) {
            const w = selection({ lane, workload: "landing/slider-drag" }, lanes)[0].w;
            const row = { lane, smoke: w.id };
            data.results.push(row);
            row.base = await smoke(a, lane, w);
            row.head = await smoke(b, lane, w);
            if (row.base.image !== row.head.image || row.base.adapter !== row.head.adapter)
                throw fail(lane + " live compositor mismatch");
        }
        if (items.some((i) => i.lane === "webgl2")) {
            data.zen = await zenSmoke(b.root);
            console.log("Zen", data.zen);
        }
        for (const b of data.builds) verify(b);
        if (!review) rmSync(images, { recursive: true });
        data.verdict = review ? "review" : "pass";
        console.log(data.verdict);
    });
});
