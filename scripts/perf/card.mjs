import assert from "node:assert/strict";
import { select, resolve, git, frozen, json } from "./build.mjs";
import { counters } from "./record.mjs";
const keys = (obj, fields) => assert.deepEqual(Object.keys(obj).sort(), fields.split(" ").sort());
const string = (v) => assert(typeof v === "string" && v.trim(), "missing text");
export const timingMetric = (lane) => (lane === "native-gpu" ? "process_cpu_ms" : "main_thread_ms");
export function validateCard(c) {
    keys(
        c,
        "schema cycle id title base claim primary cause replacement_cost lanes workloads visual mechanism allowed_changes guards invalidation risk files stop_when",
    );
    assert.equal(c.schema, 1);
    assert.match(c.cycle, /^\d{4}-\d\d-\d\d-[a-z0-9-]+$/);
    assert.match(c.base, /^(?!0+$)[0-9a-f]{40}$/);
    for (const f of ["id", "title", "replacement_cost", "stop_when"]) string(c[f]);
    for (const a of [c.files, c.cause, c.guards, c.lanes, c.workloads, c.invalidation]) {
        assert(Array.isArray(a) && a.length && new Set(a).size === a.length);
        a.forEach(string);
    }
    for (const cause of c.cause) assert.match(cause, /^.+:[1-9]\d*$/);
    assert(["normal", "escalated"].includes(c.risk));
    assert(["strict", "lsb", "optical"].includes(c.visual));
    if (c.visual !== "strict") {
        string(c.mechanism);
        assert.equal(c.risk, "escalated");
        assert(
            c.workloads.some((w) => w.startsWith("scene/")),
            "optical cards need a proof scene",
        );
    } else assert.equal(c.mechanism, null);
    assert(
        c.workloads.some((w) => /^(app|landing)\//.test(w)),
        "real app required",
    );
    for (const file of c.files) {
        assert(!file.startsWith("/") && !file.split("/").includes(".."), "repository-relative paths required");
        assert(!/^(perf|scripts\/perf)\//.test(file), "the harness is frozen");
        const required = [];
        if (/^packages\/mosaic_(core|layout|text|syntax|widgets|render)\//.test(file))
            required.push("core", "native", "webgpu");
        if (/^packages\/mosaic_web\/|^web\/mosaic_(host|stream|text|paint|renderer|gpu_contract)\.js$/.test(file))
            required.push("web-node", "webgpu", "webgl2");
        if (file === "web/mosaic_web.js") required.push("web-node", "webgpu");
        if (file === "web/mosaic_webgl.js") required.push("webgl2");
        if (file.startsWith("packages/mosaic_render_wgpu/")) required.push("core", "native", "native-gpu");
        if (/^packages\/mosaic_(platform|runtime)\//.test(file)) required.push("native", "native-idle");
        if (file.startsWith("examples/")) {
            const app = file.split("/")[1];
            if (["landing_web", "landing_ui"].includes(app)) required.push("web-node", "webgpu", "webgl2");
            if (app !== "landing_web") required.push("native");
            const match = {
                chat_demo: "app/chat-scroll",
                text_editor_app: "app/editor-type",
                landing_app: "app/landing",
                landing_ui: "app/landing",
            };
            if (app !== "landing_web") assert(c.workloads.includes(match[app]), "add workload for " + app);
            if (app === "landing_web") assert(c.workloads.some((w) => w.startsWith("landing/")));
        }
        for (const l of required) assert(c.lanes.includes(l), "missing lane " + l);
    }
    const items = select(c.lanes, c.workloads);
    const pairs = new Map(items.map(({ lane, w }) => [lane + ":" + w.id, lane]));
    const metric = (pair, m) => {
        const lane = pairs.get(pair);
        assert(lane, "unlisted workload " + pair);
        const names =
            lane === "core"
                ? ["instructions", "heap_allocs", "buffer_copies"]
                : lane === "native-idle"
                  ? ["presents"]
                  : lane.startsWith("native")
                    ? counters.filter(
                          (x) =>
                              !["wakes", "wasm_calls", "captures", "tiles", "abi_cmds", "layout_settles"].includes(x),
                      )
                    : counters;
        assert(names.includes(m), "invalid counter " + m);
    };
    const time = (pair) => {
        assert(
            pairs.has(pair) && /^(webgpu|webgl2):landing\/|^native-gpu:app\//.test(pair),
            "invalid timing workload " + pair,
        );
    };
    assert(c.guards.length <= 3);
    c.guards.forEach(time);
    const p = c.primary,
        pair = p.lane + ":" + p.workload;
    keys(p, "lane workload metric now predicted");
    if (c.claim === "counter") {
        metric(pair, p.metric);
        assert(
            Number.isSafeInteger(p.now) && Number.isSafeInteger(p.predicted) && p.predicted >= 0 && p.predicted < p.now,
        );
    } else {
        assert.equal(c.claim, "timing");
        time(pair);
        assert.equal(p.metric, timingMetric(p.lane));
        assert(p.now === null && Number.isFinite(p.predicted) && p.predicted > 0 && p.predicted < 1);
    }
    assert(c.allowed_changes && Object.getPrototypeOf(c.allowed_changes) === Object.prototype);
    for (const [k, v] of Object.entries(c.allowed_changes)) {
        const [l, w, m, ...rest] = k.split(":");
        assert(!rest.length && Number.isSafeInteger(v) && v >= 0);
        metric(l + ":" + w, m);
    }
    return items;
}
export function readCard(args) {
    assert.equal(args.length, 2, "expected CARD HEAD");
    const c = json(args[0]),
        items = validateCard(c),
        head = resolve(args[1]);
    frozen(c.base, head);
    for (const f of git("diff", "--name-only", c.base, head).split("\n").filter(Boolean))
        assert(c.files.includes(f) && !f.startsWith("perf/"), "outside card: " + f);
    return { c, items, head };
}
