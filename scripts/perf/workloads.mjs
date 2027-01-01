import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

export const hash = (data) => createHash("sha256").update(data).digest("hex");
export const web = ["web-node", "webgpu", "webgl2"],
    native = ["native", "native-gpu"];
export const lanes = [...web, ...native, "native-idle", "core"];
const pointer = (at, action, x, y, id = 1) => ({
    at,
    type: "pointer" + action,
    x,
    y,
    id,
    pointerType: "touch",
    buttons: ["down", "move"].includes(action) ? 1 : 0,
});
const series = (n, fn) => Array.from({ length: n }, (_, i) => fn(i + 1));
const drag = (x, y, dx, dy, n) => [
    pointer(0, "down", x, y),
    ...series(n, (i) => pointer(i * 16, "move", x + (dx * i) / n, y + (dy * i) / n)),
    pointer((n + 1) * 16, "up", x + dx, y + dy),
];
const landing = (id, trace, expect = {}, route = "/") => ({
    id: "landing/" + id,
    fixture: route,
    viewport: [393, 852, 3],
    motion: "reduce",
    lifecycle: "quiescent",
    trace,
    warmup_ms: 1280,
    active_ms: (trace.at(-1)?.at ?? 0) + 16,
    settle_ms: 3200,
    expect: { route, ...expect },
    captures: ["settled"],
    lanes: web,
    ratchet: true,
});
const app = (name, fixture, trace, lifecycle = "animated") => ({
    ...landing(name, []),
    trace,
    id: "app/" + name,
    fixture,
    viewport: [1024, 720, 1],
    lifecycle,
    lanes: [...native, "native-idle"],
    expect: { frames: 6 },
    ratchet: false,
});
export const workloads = [
    landing("idle", []),
    landing(
        "scroll",
        series(16, (i) => ({ type: "wheel", x: 20, y: 320, dx: 0, dy: 24, at: 16 * i })),
        { scroll: 384 },
    ),
    landing("lens-drag", drag(150, 194, 72, 160, 24), { lens: [72, 160] }),
    landing("slider-drag", drag(114, 460, 90, 0, 90), { slider: "90" }, "/optics"),
    landing("touch-rest", [
        pointer(0, "down", 30, 280),
        pointer(16, "move", 30.1, 280),
        pointer(32, "move", 30.2, 280),
        pointer(48, "move", 30.26, 280),
        pointer(160, "move", 62, 280),
        pointer(160, "move", 87, 280),
        pointer(176, "down", 95, 284, 2),
        pointer(192, "move", 98, 280, 2),
        pointer(208, "cancel", 98, 280, 2),
        pointer(224, "up", 87, 280),
        { at: 240, type: "keydown", key: "Escape" },
        { at: 256, type: "keyup", key: "Escape" },
    ]),
    landing("invalidate", [
        { type: "theme", at: 0, dark: true },
        { type: "resize", at: 32, w: 401, h: 824 },
        { type: "scale", at: 64, scale: 2.625 },
        { type: "font", at: 96 },
        { type: "visibility", at: 128, hidden: true },
        { type: "visibility", at: 160, hidden: false },
        { type: "theme", at: 192, dark: false },
        { type: "contextloss", at: 224 },
    ]),
    {
        ...landing("glass", []),
        id: "scene/glass",
        fixture: "perf/scenes/glass.mosaic",
        viewport: [360, 300, 3],
        expect: {},
        lanes: [...web, ...native],
        ratchet: false,
    },
    {
        ...landing("text", [
            { type: "theme", at: 0, dark: true },
            { type: "theme", at: 16, dark: false },
            pointer(32, "down", 48, 32),
            pointer(48, "up", 48, 32),
            { type: "text", at: 80, data: "Mosaic" },
            { type: "compositionstart", at: 96 },
            { type: "compositionupdate", at: 112, data: "候" },
            { type: "compositionend", at: 128, data: "β" },
            { type: "keydown", at: 160, key: "a", ctrlKey: true },
            { type: "keyup", at: 176, key: "a", ctrlKey: true },
            { type: "copy", at: 192 },
        ]),
        id: "scene/text",
        fixture: "perf/scenes/text.mosaic",
        viewport: [360, 300, 3],
        lifecycle: "periodic",
        expect: { selection: "Mosaicβ" },
        lanes: [...web, ...native],
        ratchet: false,
    },
    app("landing", "landing_app", ["wait:2", "scroll:0,-3"]),
    app("chat-scroll", "chat_demo", ["move:510,350", "wait:2", "scroll:0,6", "scroll:0,6"]),
    app(
        "editor-type",
        "text_editor_app",
        ["down:503,270", "up:503,270", "text:Mosaic", "key:Left", "text:!"],
        "periodic",
    ),
    ...["signals", "layout-leaf", "layout-full", "text-shape", "flatten", "encode"].map((name) => ({
        ...landing(name, []),
        id: "core/" + name,
        fixture: name,
        expect: {},
        lanes: ["core"],
        ratchet: false,
    })),
];
export function validate(w) {
    assert.deepEqual(Object.keys(w).sort(), Object.keys(landing("", [])).sort());
    assert.match(w.id, /^[a-z]+\/[a-z-]+$/);
    assert.ok(w.lanes.length && w.lanes.every((l) => lanes.includes(l)));
    assert.ok(w.viewport.length === 3 && w.viewport.every((v) => Number.isFinite(v) && v > 0));
    assert.ok(
        ["reduce", "no-preference"].includes(w.motion) && ["animated", "periodic", "quiescent"].includes(w.lifecycle),
    );
    assert.ok([w.warmup_ms, w.active_ms, w.settle_ms].every((v) => Number.isSafeInteger(v) && v >= 0));
    assert.ok(
        typeof w.fixture === "string" &&
            Array.isArray(w.trace) &&
            Array.isArray(w.captures) &&
            typeof w.ratchet === "boolean" &&
            w.expect &&
            typeof w.expect === "object",
    );
    if (w.lanes.includes("web-node"))
        for (const e of w.trace) {
            const fields = {
                wheel: "x y dx dy",
                theme: "dark",
                scale: "scale",
                resize: "w h",
                visibility: "hidden",
                font: "",
                keydown: e.ctrlKey ? "key ctrlKey" : "key",
                keyup: e.ctrlKey ? "key ctrlKey" : "key",
                copy: "",
                compositionstart: "",
                text: "data",
                compositionupdate: "data",
                compositionend: "data",
                navigate: "route",
                contextloss: "",
            };
            const keys = /^pointer(down|move|up|cancel)$/.test(e.type) ? "x y id pointerType buttons" : fields[e.type];
            assert.notEqual(keys, undefined);
            assert.deepEqual(Object.keys(e).sort(), ("type at " + keys).trim().split(" ").sort());
            assert.ok(Number.isInteger(e.at) && e.at % 16 === 0 && e.at >= 0 && e.at < w.active_ms);
        }
}
for (const w of workloads) validate(w);
assert.equal(new Set(workloads.map((w) => w.id)).size, workloads.length);
export function digest(w) {
    const files = ["scripts/perf/record.mjs", "scripts/perf/drive.mjs", "scripts/perf/node.mjs", "web/test_page.mjs"];
    if (w.fixture.endsWith(".mosaic")) files.push(w.fixture);
    return hash(JSON.stringify([w, ...files.map((f) => hash(readFileSync(f)))]));
}
