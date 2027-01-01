import { build, cli, options, report, selection, verify } from "./build.mjs";
import { collect, coreNoise } from "./lanes.mjs";
import { lanes } from "./workloads.mjs";
import assert from "node:assert/strict";

cli(async () => {
    const opts = options("cycle lane workload");
    assert.equal(opts.args.length, 1, "expected SHA --cycle C [--lane L] [--workload W]");
    await report("trace", opts.cycle, async (data) => {
        const items = selection(opts, lanes),
            b = build(opts.args[0], items, data);
        const kinds = new Set();
        for (const item of items) {
            const row = { lane: item.lane, workload: item.w.id };
            data.results.push(row);
            Object.assign(row, await collect(b, item, data.dir, true));
            if (item.lane === "core") {
                const repeat = await collect(b, item, data.dir);
                row.tolerance = coreNoise(row, repeat);
                row.noise = Object.fromEntries(
                    Object.entries(row.totals).map(([k, n]) => [k, Math.abs(n - repeat.totals[k])]),
                );
            }
            if (item.lane === "native-idle")
                console.log(row.workload, row.idle_state, row.presents_per_second, "presents/s");
            for (const k of Object.keys(row.kinds ?? {})) kinds.add(+k);
            const causes = {};
            for (const p of row.passes ?? []) {
                const key =
                    typeof p === "string"
                        ? p
                        : [p.reopen ?? p.role, p.site, ...new Set(p.pipelines.map((v) => v[0] ?? v.program))].join(" ");
                const group = (causes[key] ??= { count: 0, gpu_ms: null });
                group.count++;
                if (p.gpu_ms != null) group.gpu_ms += p.gpu_ms;
            }
            row.causes = causes;
            console.log(row.lane, row.workload, row.totals, row.gpu_ms, causes, row.hot?.slice(0, 5) ?? row.log ?? "");
        }
        data.unseen = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 16, 23, 24, 25].filter((k) => !kinds.has(k));
        console.log("Unseen ABI draw opcodes", data.unseen);
        verify(b);
    });
});
