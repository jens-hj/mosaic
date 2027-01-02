// node --test web/mosaic_host.test.mjs
// Run just build-wasm first, or set MOSAIC_WASM to test another build.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { MosaicModule, decodeCommands, mountMosaicHost } from "./mosaic_host.js";
import { ADD, EXCLUDE, INTERSECT, SUBTRACT, brushes, combineMasks, encode, gradientStops, maskAlpha, samplePaint } from "./mosaic_paint.js";
import { SnapshotRuns, missingEffect, packBox } from "./mosaic_renderer.js";
import { FRAGMENT_SHAPE, FrameDecoder, META_WORDS, SHAPE, decodeMeta } from "./mosaic_stream.js";
import { measureRuns } from "./mosaic_text.js";
import { BOX_FLOATS, GLASS_FLOATS, blurLevel, packBackdrop } from "./mosaic_web.js";
import { openPage, textWidth } from "./test_page.mjs";

const size = n => [n % 65536, Math.floor(n / 65536)];
const record = (op, ...words) => [op, ...size(words.length + 3), ...words];
const color = [0, 0.5, 1, 1], rect = [3, 5, 80, 90], key = [0x3210, 0x7654, 0xba98, 0xfedc];
const outline = [...rect, 1, 2, 3, 4, 2, 2, 4, 4, 0.25];
const stroke = [2, -1, 15, 1, ...color];
const font = [17, 550, 1, 0.5, ...size(6), ...size(4)];
const light = Array.from({ length: 16 }, (_, i) => i);
const glass = behind => [...outline, behind, 6.5, 1.25, 3, -4, 12, 20, 1.5, 0.5, 6, 7, 18, 2.5, 2, 1, 9, 0, 0.75,
    ...size(1), ...light, ...color, 1, ...stroke, 2.5];

test("all scene records decode in order with UTF-8 byte spans and full-width keys", () => {
    const pool = new TextEncoder().encode("é🍒mono");
    const words = new Float32Array([
        ...record(1, ...color), ...record(12, ...key, 1, 1, 0, 0, 0, 0, 4, 0, 0, 0),
        ...record(13, ...key, 1, 1, 4, 0, 0, 0, 1, 0, 0, 0), ...record(4, ...outline, 1),
        ...record(6, 0.25, 1, ...rect, ...size(1), ...rect, ...key, 0, 0, 1, 1, 0.5, 1, 1, 2, 1, ...color),
        ...record(2, ...outline, 0, 2, 9, 11, 41, 55, 3, 2, ...size(2), 0, ...color, 0.5, ...color,
            ...size(1), ...stroke, ...size(1), -3, 8, 4, 0, ...color),
        // Two contours: a closed one with two points, and an open one with one.
        ...record(2, ...outline, 2, 1, 1, 4, 1, ...size(2), 1, ...size(2), 1, 2, 3, 4, 0, ...size(1), 5, 6,
            8, ...size(1), 256, 0.5, 1, ...color, ...size(0), ...size(0)),
        ...record(3, 2, 4, 0.5, ...font, 60, 40, 1, ...color, ...size(1), ...size(0), ...size(6), 7, 8, 9,
            ...size(1), ...key, ...rect),
        ...record(8, ...glass(1)), ...record(10, ...glass(0)), ...record(9, ...key, ...rect, 0, 0, 1, 1, 0.125),
        ...record(14, ...font, ...size(0), ...size(2)), ...record(11), ...record(7), ...record(5),
    ]);
    const result = Array.from(decodeCommands(words, pool));
    assert.deepEqual(result.map(r => r.op), [1, 12, 13, 4, 6, 2, 2, 3, 8, 10, 9, 14, 11, 7, 5]);
    const [, , glyphs, clip, layer, box, path, text, lens, foreground, image, measure] = result;
    assert.equal(glyphs.offset, 4);
    assert.equal(clip.inverted, 1);
    assert.deepEqual(layer.bounds, rect);
    assert.deepEqual([layer.masks[0].composite, layer.masks[0].opacity], [2, 0.5]);
    assert.deepEqual(box.fill.coords, [9, 11, 41, 55]);
    assert.deepEqual([box.fill.space, box.fill.extend, box.fill.stops[1].at], [3, 2, 0.5]);
    assert.equal(box.strokes[0].offset, -1);
    assert.deepEqual(box.shadows[0].props, [-3, 8, 4, 0]);
    assert.equal(path.evenOdd, 1);
    assert.deepEqual(path.contours, [{ closed: 1, points: [[1, 2], [3, 4]] }, { closed: 0, points: [[5, 6]] }]);
    assert.deepEqual(path.fill.layers, [{ blend: 256, opacity: 0.5, paint: { kind: 1, color } }]);
    assert.deepEqual(text.lines, [{ text: "é🍒", x: 7, baseline: 8, width: 9 }]);
    assert.deepEqual(text.font, { size: 17, weight: 550, italic: 1, spacing: 0.5, family: "mono" });
    assert.equal(text.glyphs[0].key, 0xfedcba9876543210n);
    assert.equal(lens.border.width, 2);
    assert.equal(lens.easePx, 2.5);
    assert.deepEqual([lens.behind, foreground.behind, foreground.index], [1, 0, 1.5]);
    assert.equal(image.key, 0xfedcba9876543210n);
    assert.equal(measure.text, "é");
});

test("bad lengths cannot cross a record boundary or stall the decoder", () => {
    const bad = [[1], [1, 0, 0], [1, 3], [1, 4, 0, 7], [1, 100, 0], [1, 3, 1], [1, 3.5, 0], record(5, 1), record(99),
        record(1, ...color, 0), record(14, ...font, ...size(0), ...size(5))];
    for (const words of bad) assert.throws(() => Array.from(decodeCommands(words, new Uint8Array())), RangeError);
});

test("U-3 lengths and offsets past 2^24 and 2^16 stay exact", () => {
    const n = 40_000, points = Array.from({ length: 2 * n }, (_, i) => i);
    const words = new Float32Array(record(2, ...outline, 2, 0, 0, 4, 0, ...size(1), 1, ...size(n), ...points, 0, ...size(0), ...size(0)));
    assert.equal(Array.from(decodeCommands(words, new Uint8Array()))[0].contours[0].points.length, n);
    const meta = decodeMeta(new Float32Array([...size(2 ** 24 + 1), ...size(2 ** 25 + 3), ...Array(META_WORDS - 4).fill(0)]));
    assert.deepEqual([meta.words, meta.pool], [2 ** 24 + 1, 2 ** 25 + 3]);
});

test("U-3 a module of another version is refused before anything runs", () => {
    assert.throws(() => new MosaicModule({ mosaic_web_version: () => 6 }), /version 6.*needs 7/);
    assert.throws(() => new MosaicModule({ mosaic_web_version: () => 8 }), /version 8.*needs 7/);
    assert.throws(() => new MosaicModule({}), /version unknown/);
});

test("fragment records own their lanes, accept parameter-only updates and reject malformed input", () => {
    const decoder = new FrameDecoder(), pool = new Uint8Array();
    const lanes = Array.from({ length: 32 }, (_, i) => i);
    const make = (values = lanes, geometry = [0], fill = [1, ...color]) => Float32Array.from(record(
        FRAGMENT_SHAPE, ...size(0xffffffff), ...values, ...outline, ...geometry, ...fill, ...size(0), ...size(0)));
    const words = make(), [shape] = decoder.read(words, pool);
    assert.equal(shape.fragment.id, 0xffffffff);
    words[36] = -1;
    assert.deepEqual([...shape.fragment.params], lanes);
    assert.equal(decoder.read(words, pool)[0], shape);
    assert.equal(shape.fragment.params[31], -1);
    assert.equal(decoder.decoded, 0);
    for (const bad of [make(lanes.slice(1)), make([...lanes, 1]), make(lanes.with(16, NaN)),
        make(lanes, [1, 0, Math.PI, 0]), make(lanes, [0], [0])])
        assert.throws(() => decoder.read(bad, pool), RangeError);
});

test("a WASM trap retires the instance, including its cleanup exports", () => {
    const trap = new WebAssembly.RuntimeError("unreachable");
    const app = new MosaicModule({
        mosaic_web_version: () => 7,
        mosaic_web_create: () => 1n,
        memory: new WebAssembly.Memory({ initial: 1 }),
        blood_alloc: () => 16,
        mosaic_web_push_text_input() { throw trap; },
        mosaic_web_destroy: () => assert.fail("destroy after trap"),
        blood_free: () => assert.fail("free after trap"),
    });
    app.open(100, 100);
    assert.throws(() => app.send("push_text_input", "a"), error => error === trap);
    assert.throws(() => app.send("push_text_input", "b"), /retired/);
    app.close();
});

const ramp = [{ at: 0, color: [1, 0, 0, 1] }, { at: 1, color: [0, 0.2, 1, 1] }], cream = [1, 0.8, 0.4, 1];
const solid = (paintColor, opacity = 1, blend = 0) => ({ blend, opacity, paint: { kind: 1, color: paintColor } });
const line = (coords, space, extend, stops = ramp) => ({ kind: 2, coords, space, extend, stops });
// Each fills a box of 32 x 32 at 0, 32. The colors come from the native renderer, read back from
// the pixels whose top left corners these are. It samples paints at the corner.
const SPOTS = [[3, 40], [13, 45], [26, 58]];
const PAINTS = {
    "Oklab reflect": [line([0, 32, 8, 32], 0, 2), [192, 100, 131], [192, 100, 131], [116, 122, 207]],
    "sRGB repeat": [line([0, 32, 8, 32], 3, 1), [159, 47, 96], [96, 78, 159], [191, 31, 64]],
    "linear diamond": [{ kind: 6, coords: [16, 48, 16, 8], space: 2, extend: 0, stops: ramp },
        [0, 124, 255], [177, 94, 198], [0, 124, 255]],
    "Oklab": [line([0, 32, 32, 32], 0, 0), [240, 54, 59], [187, 103, 138], [100, 123, 219]],
    "Oklch": [line([0, 32, 32, 32], 1, 0), [252, 0, 77], [214, 50, 188], [117, 101, 255]],
    "linear light": [line([0, 32, 32, 32], 2, 0), [244, 37, 86], [202, 80, 171], [120, 112, 233]],
    "fade to nothing": [line([0, 32, 32, 32], 0, 0, [{ at: 0.25, color: [1, 0, 0, 1] }, { at: 0.75, color: [0, 0, 0, 0] }]),
        [255, 0, 0], [216, 0, 0], [0, 0, 0]],
    "stack": [{ kind: 8, layers: [solid([0, 0.1, 0.6, 1]), solid(cream, 0.5), solid(cream, 0.25, 256),
        solid([0.5, 1, 0.2, 1], 0.5, 512)] }, [198, 211, 162], [198, 211, 162], [197, 211, 161]],
    "added group": [{ kind: 8, layers: [solid([0, 0.1, 0.6, 1]), { blend: 256, opacity: 0.5, paint: { kind: 8, layers: [
        solid(cream), { blend: 0, opacity: 0.5, paint: line([0, 32, 32, 32], 0, 0) }] } }] },
        [202, 171, 226], [187, 176, 233], [171, 179, 247]],
    "mesh": [{ kind: 7, coords: [0, 32, 32, 32], cols: 2, rows: 2, space: 0, colors: [[1, 0, 0, 1], [0, 0.2, 1, 1], [0, 1, 0, 1], cream] },
        [233, 110, 46], [189, 160, 128], [213, 222, 172]],
    "ellipse repeat": [{ kind: 4, coords: [16, 48, 8, 4], space: 0, extend: 1, stops: ramp },
        [154, 115, 172], [92, 123, 224], [104, 123, 215]],
    "angular": [{ kind: 5, coords: [16, 48, 1, 0], space: 0, extend: 0, stops: ramp },
        [183, 105, 143], [175, 108, 150], [40, 124, 248]],
    "angle": [{ kind: 3, coords: [30, 0, 0, 0], space: 0, extend: 0, stops: ramp },
        [231, 69, 77], [187, 103, 138], [99, 123, 219]],
    "light alone": [{ kind: 8, layers: [solid(cream, 0.5, 256)] }, [187, 170, 124], [188, 170, 124], [187, 169, 123]],
};
const near = (actual, expected, slack, message) => {
    for (const [i, v] of expected.entries()) assert.ok(Math.abs(actual[i] - v) <= slack, `${message}: ${actual} is not ${expected}`);
};

test("R-WEB-03 paints sample to the colors that the native renderer draws", () => {
    for (const [name, [paint, ...expected]] of Object.entries(PAINTS)) {
        for (const [i, [x, y]] of SPOTS.entries()) {
            const shown = samplePaint(paint, x, y, [0, 32, 32, 32]).slice(0, 3).map(v => encode(Math.min(1, Math.max(0, v))) * 255);
            // The native renderer dithers by half a step.
            near(shown, expected[i], 1.6, name);
        }
    }
});

/** Context that keeps the gradients made with it, and mixes them like a canvas does. */
function gradientContext() {
    const make = kind => (...coords) => ({ kind, coords, stops: [], addColorStop(at, style) { this.stops.push([at, style]); } });
    return { canvas: { width: 64, height: 96 }, createLinearGradient: make("linear"), createRadialGradient: make("radial"),
        createConicGradient: make("conic") };
}
function mixStops(stops, t) {
    const rgba = style => style.match(/[\d.e-]+/g).map(Number);
    const i = Math.max(1, stops.findIndex(([at]) => at >= t)), [a, from] = stops[i - 1], [b, to] = stops[i];
    const f = b > a ? (t - a) / (b - a) : 1;
    return rgba(from).map((v, c) => v + (rgba(to)[c] - v) * f);
}

test("R-WEB-03 canvas gradients keep the space and the extend mode of a paint", () => {
    const box = [0, 32, 32, 32], place = {
        linear: ([ax, ay, bx, by], x, y) => ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2),
        conic: ([start, cx, cy], x, y) => (((Math.atan2(y - cy, x - cx) - start) / (2 * Math.PI)) % 1 + 1) % 1,
    };
    for (const name of ["Oklab reflect", "sRGB repeat", "Oklab", "Oklch", "linear light", "angular", "angle"]) {
        const [paint, ...expected] = PAINTS[name];
        const [{ style, op }, ...rest] = brushes(gradientContext(), paint, box, box, 1);
        assert.ok(op === "source-over" && !rest.length);
        for (const [i, [x, y]] of SPOTS.entries())
            near(mixStops(style.stops, place[style.kind](style.coords, x, y)), expected[i], 2, name);
    }
    const circle = { kind: 4, coords: [16, 48, 4, 4], space: 0, extend: 2, stops: ramp };
    const [{ style }] = brushes(gradientContext(), circle, box, box, 1);
    // The far corners are 22.6 away, which takes six radii.
    assert.deepEqual(style.coords, [16, 48, 0, 16, 48, 24]);
    near(mixStops(style.stops, 6 / 24), samplePaint(circle, 22, 48, box).map(v => encode(v) * 255).slice(0, 3), 1, "circle");
    // A stop in the middle of a ramp gives a hard edge both of its colors.
    const hard = [{ at: 0, color: [1, 0, 0, 1] }, { at: 0.5, color: [1, 0, 0, 1] }, { at: 0.5, color: [0, 0, 1, 1] }, { at: 1, color: [0, 0, 1, 1] }];
    const at = gradientStops({ space: 0, extend: 0, stops: hard }).filter(s => s.at === 0.5).map(s => s.color);
    near(at[0], [1, 0, 0, 1], 1e-3, "before the edge");
    near(at.at(-1), [0, 0, 1, 1], 1e-3, "after the edge");
});

test("R-WEB-03 stacks of plain colors become one color", () => {
    const [paint] = PAINTS.stack, [{ style, op }] = brushes(gradientContext(), paint, rect, rect, 1);
    assert.equal(op, "source-over");
    near(style.match(/[\d.]+/g).map(Number), [198, 211, 162], 1, "stack");
    // Light without anything under it can only be added.
    assert.deepEqual(brushes(gradientContext(), PAINTS["light alone"][0], rect, rect, 1).map(b => b.op), ["lighter"]);
});

const lens = {
    rect: [10, 20, 30, 40], radii: [1, 2, 3, 4], exps: [2, 3, 4, 5], rotation: Math.PI / 2, behind: 1, sigma: 10,
    scale: 1.25, translate: [3, -4], bezel: 12, thickness: 20, index: 1.5, dispersion: 0.5, profile: 6,
    displacement: { amplitude: 7, width: 18, power: 2.5, kind: 2 }, kernel: { kind: 1, strength: 9 }, programs: 0,
    gloss: 0.75, lights: [light, light],
};

test("R-WEB-04 glass reaches the GPU with its lights, profile, transform and corners", () => {
    const words = record(8, ...glass(1)), [s] = decodeCommands(new Float32Array(words), new Uint8Array());
    assert.deepEqual([s.sigma, s.scale, s.translate, s.profile, s.gloss], [6.5, 1.25, [3, -4], 6, 0.75]);
    assert.deepEqual([s.displacement, s.kernel], [lens.displacement, lens.kernel]);
    assert.deepEqual(s.lights, [light]);

    const packed = Array.from(packBackdrop(lens, 400, 300, 2));
    assert.equal(packed.length, GLASS_FLOATS);
    assert.deepEqual(packed.slice(0, 12), [25, 40, 15, 20, 1, 2, 3, 4, 2, 3, 4, 5]);
    near(packed.slice(12, 16), [0, 1, 4, 2], 1e-6, "rotation");
    assert.deepEqual(packed.slice(16, 24), [1.25, 3, -4, 9, 12, 20, 1.5, 6]);
    assert.deepEqual(packed.slice(24, 34), [7, 18, 2.5, 2, 2, 0.75, 0.5, 1, 400, 300]);
    assert.deepEqual(packed.slice(36, 68), [...light, ...light]);
    assert.deepEqual([3, 4.5, 13, 30].map(v => blurLevel(v).reduction), [1, 2, 4, 8]);
});

test("R-WEB-04 siblings behind one group share a snapshot", () => {
    const runs = new SnapshotRuns(), at = (behind, x, y, w = 20, h = 20) => ({ behind, rect: [x, y, w, h] });
    assert.equal(runs.shares(at(1, 0, 0), 0), false);
    assert.equal(runs.shares(at(1, 30, 0), 0), true);
    // Glass in the content of a card leaves the run open, glass beside the cards ends it.
    assert.equal(runs.shares(at(0, 32, 2, 10, 10), 0), false);
    assert.equal(runs.shares(at(1, 60, 0), 0), true);
    assert.equal(runs.shares(at(0, 45, 0), 0), false);
    assert.equal(runs.shares(at(1, 90, 0), 0), false);
    // Another layer has another picture, which is gone with the layer.
    assert.equal(runs.shares(at(1, 0, 0), 1), false);
    runs.leave(0);
    assert.equal(runs.shares(at(1, 0, 0), 1), false);
});

test("R-WEB-04 effects that the browser leaves out are named", () => {
    assert.equal(missingEffect(lens, {}), "");
    assert.match(missingEffect(lens, null), /WebGPU/);
    assert.equal(missingEffect({ ...lens, bezel: 0, displacement: { amplitude: 0, kind: 0 }, kernel: { kind: 0 } }, null), "");
    assert.match(missingEffect({ ...lens, kernel: { kind: 2, strength: 1 } }, {}), /kernel/);
    assert.match(missingEffect({ ...lens, programs: 1 }, {}), /WGSL/);
    const box = { rect, radii: [4, 4, 4, 4], exps: [2, 2, 2, 2], rotation: 0, geometry: 0, fill: { kind: 1, color }, strokes: [], shadows: [] };
    assert.equal(packBox(box).length, BOX_FLOATS);
    const rim = { ...box, fill: null, strokes: [{ edges: 15, width: 2, offset: -1, paint: box.fill }] };
    assert.deepEqual(packBox(rim), packBox({ ...rim, fill: { kind: 1, color: [0, 0, 0, 0] } }));
    assert.equal(packBox({ ...rim, strokes: [] }), null);
    assert.equal(packBox({ ...rim, strokes: [{ ...rim.strokes[0], offset: 0 }] }), null);
    assert.equal(packBox({ ...box, radii: [4, 4, 4, 0] }), null);
});

test("R-WEB-09 masks combine to the values that the native renderer reads back", () => {
    const full = [0, 0, 32, 32], half = [0, 0, 16, 32];
    const mask = (opacity, composite, more) => ({ rect: full, key: 0n, uv: [0, 0, 1, 1], opacity, composite, inverted: 0,
        luminance: 0, paint: { kind: 1, color: [1, 1, 1, 1] }, ...more });
    const white = { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) };
    // White under the masks on black, at (4, 16) and (24, 16).
    const cases = [
        ["subtract, intersect", [mask(1, SUBTRACT), mask(1, INTERSECT)], 0, 0],
        ["two halves", [mask(0.5, ADD), mask(0.5, ADD)], 255, 255],
        ["less a quarter", [mask(1, ADD), mask(0.25, SUBTRACT)], 224, 224],
        ["three quarters of a half", [mask(0.75, ADD), mask(0.5, INTERSECT)], 165, 165],
        ["exclude", [mask(0.75, ADD), mask(0.25, EXCLUDE)], 207, 207],
        ["intersect first", [mask(0.5, INTERSECT), mask(0.25, ADD, { rect: half })], 225, 188],
        ["lone paint", [mask(1, SUBTRACT)], 255, 255],
        ["lone image", [mask(1, SUBTRACT, { key: 1n })], 0, 0],
        ["inverted in its bounds", [mask(1, ADD), mask(0.25, INTERSECT, { rect: half, inverted: 1 })], 224, 0],
        ["exclude a half", [mask(1, ADD, { rect: half }), mask(1, EXCLUDE)], 0, 255],
        ["luminance", [mask(1, ADD, { luminance: 1, paint: line([0, 0, 32, 0], 0, 0) }), mask(0.5, INTERSECT)], 93, 93],
        ["image", [mask(0.5, INTERSECT, { key: 1n })], 188, 188],
    ];
    for (const [name, masks, left, right] of cases) {
        const alpha = maskAlpha(masks, () => white, 0, 0, 32, 32, 1);
        near([4, 24].map(x => encode(alpha[16 * 32 + x] / 255) * 255), [left, right], 1, name);
    }
    assert.deepEqual([...combineMasks(new Uint8ClampedArray([200, 100]), new Uint8ClampedArray([100, 200]), ADD)], [255, 255]);
    // The area may start anywhere, at any scale.
    const part = maskAlpha([mask(1, ADD, { rect: [10, 10, 4, 4] })], null, 9, 9, 8, 8, 2);
    assert.deepEqual([part[0], part[2 * 8 + 1], part[2 * 8 + 2], part.at(-1)], [0, 0, 255, 255]);
});

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
const skip = process.env.MOSAIC_WASM === undefined && !existsSync(wasm);
/** Runs `body` with a page that is closed again even if it fails. */
const onPage = (name, options, body) => test(name, { skip }, async () => {
    const page = await openPage(mountMosaicHost, wasm, options);
    try { await body(page); } finally { page.close(); }
});

test("the module needs nothing from the page", { skip }, async () => {
    const { readFile } = await import("node:fs/promises");
    assert.deepEqual(WebAssembly.Module.imports(await WebAssembly.compile(await readFile(wasm))), []);
});

test("the same v7 WASM emits ordinary shapes until a host enables fragment fills on that handle", { skip }, async () => {
    const { readFile } = await import("node:fs/promises");
    const { instance } = await WebAssembly.instantiate(await readFile(wasm));
    const current = new MosaicModule(instance.exports);
    const legacy = new MosaicModule({ ...instance.exports, mosaic_web_enable_fragment_fills_v1: undefined });
    current.open(800, 600, "fragment");
    legacy.open(800, 600, "fragment");
    const read = app => {
        const { words, pool } = app.frame(app.tick(0));
        return [...decodeCommands(words, pool)].filter(s => s.op === SHAPE || s.op === FRAGMENT_SHAPE);
    };
    try {
        const shapes = read(current), old = read(legacy);
        assert.deepEqual(shapes.map(s => s.fragment.id), [65537, 2, 2]);
        assert.equal(shapes[0].fragment.params[31], 1);
        assert.deepEqual(shapes.map(({ fragment, ...s }) => ({ ...s, op: SHAPE })), old);
    } finally {
        current.close();
        legacy.close();
    }
});

onPage("the demo keeps focus and text, and gives way to a source", {}, page => {
    assert.ok(page.texts.includes("Mosaic"));
    assert.match(page.warnings.join(), /WebGPU/);
    assert.equal(page.app.reduced.length, 1);
    const hint = page.lines.find(l => l.text === "Type a title");
    page.click(hint.x + 2, hint.y - 2);
    assert.equal(document.activeElement, page.ime);
    page.type("Åβ");
    page.settle();
    assert.deepEqual(page.texts.filter(t => t === "Åβ").length, 2);
    page.send(page.window, "blur");
    page.settle();
    assert.equal(document.activeElement, page.canvas);
    assert.ok(page.app.setDslSource('text "Reloaded"'));
    page.settle();
    assert.deepEqual(page.texts, ["Reloaded"]);
    assert.ok(page.app.setDslSource(""));
    page.settle();
    assert.ok(page.texts.includes("Mosaic"));
});

onPage("R-WEB-01 a lone input takes text", { source: 'input "hello" w: 200px h: 40px' }, page => {
    page.click(2, 2);
    assert.equal(document.activeElement, page.ime);
    page.type("Z");
    page.settle();
    assert.equal(page.texts.length, 1);
    assert.ok(page.texts[0].includes("Z") && page.texts[0].length === 6);
});

onPage("R-WEB-01 state follows its control, and problems reach the page", {
    source: '$state name = "hello"\ncol {\n  input label: $name w: 200px h: 40px @change: named(7)\n  text "Hi $name"\n}',
}, page => {
    page.click(2, 2);
    for (const letter of "XY") {
        page.type(letter);
        page.settle();
    }
    assert.ok(page.texts[0].includes("XY"));
    assert.equal(page.texts[1], `Hi ${page.texts[0]}`);
    assert.deepEqual(page.events.at(-1), { event: "change", handler: "named", value: page.texts[0], args: ["7"] });

    assert.equal(page.app.setDslSource("col {\n  txet \"typo\"\n}"), false);
    page.settle();
    assert.match(page.diagnostics.at(-1), /^2:3: /);
    assert.equal(page.texts[1], `Hi ${page.texts[0]}`);
    assert.ok(page.app.setDslSource('col { for i in 0..100001 { text "cell" } }'));
    page.settle();
    assert.match(page.diagnostics.at(-1), /100000/);
    assert.ok(page.app.setDslSource('text "fine"'));
    page.settle();
    assert.equal(page.diagnostics.at(-1), "");
});

onPage("R-WEB-02 measured text sets the layout, and is drawn line by line", {
    source: 'row align: start {\n  text "iii"\n  text "WWW"\n  text "|"\n}',
}, page => {
    const [a, b, c] = page.lines.map(l => l.x);
    assert.deepEqual([b - a, c - b], [textWidth("iii"), textWidth("WWW")]);
    // A font that arrives late changes every width.
    const before = page.canvas.calls.length;
    page.send(page.fonts, "loadingdone");
    assert.ok(page.busy && before);
    page.settle();
    assert.deepEqual(page.lines.map(l => l.x), [a, b, c]);
});

test("R-WEB-02 graphemes are measured whole and in context", () => {
    const asked = [], ctx = { measureText(text) {
        asked.push(text);
        // Each pair of letters is drawn closer together by one.
        return { width: 10 * Array.from(new Intl.Segmenter().segment(text)).length - Math.max(0, text.trim().length - 1) * (/^AV/.test(text) ? 1 : 0),
            fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 };
    } };
    const run = { font: { size: 12, weight: 400, italic: 0, spacing: 1, family: "Fira Code, monospace" }, text: "AV 👩‍👩‍👧" };
    assert.deepEqual([...measureRuns(ctx, [run])], [9, 3, 4, 0, 1, 10, 1, 9, 1, 10, 5, 10]);
    assert.deepEqual([ctx.font, ctx.letterSpacing], ['400 12px "Fira Code", monospace', "1px"]);
    assert.deepEqual(asked, ["", "A", "AV", "AV ", "👩‍👩‍👧"]);
    asked.length = 0;
    const same = { ...run.font }, bigger = { ...same, size: 15 };
    const batch = measureRuns(ctx, [{ font: same, text: "AV" }, { font: run.font, text: "0.5" }, { font: bigger, text: "1" }]);
    assert.deepEqual([...batch.slice(0, 8)], [9, 3, 2, 0, 1, 10, 1, 9]);
    assert.deepEqual(asked, ["", "A", "AV", "0", "0.", "0.5", "", "1"]);
});

onPage("R-WEB-05 a focused input sleeps between the blinks of its caret", { source: 'input "hello" w: 200px h: 40px' }, page => {
    page.click(2, 2);
    page.settle();
    const frames = page.pass(20 * 16);
    assert.ok(frames <= 1, `${frames} frames in 20 ticks`);
    assert.equal(page.busy, false);
    assert.ok(page.wake > 0 && page.wake <= 1000, `wakes in ${page.wake} ms`);
    // Two seconds are up to four blinks with two frames each, not 125 frames.
    const blinks = page.pass(2000);
    assert.ok(blinks >= 3 && blinks <= 8, `${blinks} frames in two seconds`);
    page.send(page.window, "blur");
    page.settle();
    assert.equal(page.wake, Infinity);
});

onPage("R-WEB-06 copy, cut and paste go through the clipboard of the event", { source: 'input "hello" w: 200px h: 40px' }, page => {
    page.click(2, 2);
    // The browser only sends clipboard events for keys that nobody prevented.
    for (const letter of "cxv") assert.equal(page.key(letter, { ctrlKey: true }).defaultPrevented, false);
    assert.equal(page.key("a", { ctrlKey: true }).defaultPrevented, true);
    assert.equal(page.clipboard("copy"), "hello");
    page.settle();
    assert.deepEqual(page.texts, ["hello"]);
    assert.equal(page.clipboard("cut"), "hello");
    page.settle();
    assert.ok(!page.texts.includes("hello"));
    page.clipboard("paste", "Wi é");
    page.settle();
    assert.deepEqual(page.texts, ["Wi é"]);
});

onPage("R-WEB-07 the browser's history and the router move together", {}, page => {
    const { history } = page, go = path => { page.app.navigate(path); page.settle(); };
    go("/a");
    go("/b é");
    assert.deepEqual([history.length, history.at, location.hash], [3, 2, "#/b%20%C3%A9"]);
    history.back();
    page.pass(1);
    page.settle();
    assert.deepEqual([page.app.route, history.length, history.at], ["/a", 3, 1]);
    history.forward();
    page.pass(1);
    page.settle();
    assert.deepEqual([page.app.route, history.length, history.at], ["/b é", 3, 2]);
    history.go(-2);
    page.pass(1);
    page.settle();
    assert.deepEqual([page.app.route, history.length], ["/", 3]);
    history.type("#/typed");
    page.settle();
    assert.deepEqual([page.app.route, history.length, history.state], ["/typed", 2, { mosaic: 1 }]);
});

onPage("R-WEB-07 a page that opens on a route has no entry before it", { hash: "#/deep" }, page => {
    assert.deepEqual([page.app.route, page.history.length], ["/deep", 1]);
    page.app.navigate("/next");
    page.settle();
    page.history.back();
    page.pass(1);
    page.settle();
    assert.deepEqual([page.app.route, page.history.length, page.history.at], ["/deep", 2, 0]);
});

onPage("R-WEB-08 a pointer that the browser takes away undoes its press", {
    source: '$state level = 2\ncol {\n  slider min: 0 max: 10 value: $level h: 20px\n  text "Level $level"\n}',
}, page => {
    const level = () => page.texts.at(-1);
    const start = level();
    const lost = {
        pointercancel: () => page.pointer("pointercancel", 200, 10),
        lostpointercapture: () => page.pointer("lostpointercapture", 200, 10),
        blur: () => page.send(page.window, "blur"),
    };
    for (const [name, lose] of Object.entries(lost)) {
        page.pointer("pointerdown", 200, 10);
        page.settle();
        assert.equal(level(), "Level 5.0");
        lose();
        page.settle();
        assert.equal(level(), start, name);
        page.pointer("pointermove", 380, 10);
        page.settle();
        assert.equal(level(), start, `${name} left the slider grabbed`);
    }
    // A capture that ends with a normal release keeps the value.
    page.click(200, 10);
    page.settle();
    assert.equal(level(), "Level 5.0");
});

onPage("R-WEB-08 each finger is followed by its id", {
    source: '$state level = 2\ncol {\n  slider min: 0 max: 10 value: $level h: 20px\n  text "Level $level"\n}',
}, page => {
    const finger = (type, pointerId, x) => {
        page.pointer(type, x, 10, { pointerId, pointerType: "touch", isPrimary: pointerId === 7 });
        page.settle();
        return page.texts.at(-1);
    };
    const start = page.texts.at(-1);
    assert.equal(finger("pointerdown", 7, 200), "Level 5.0");
    // A second finger makes it a pinch, which takes the press back.
    assert.equal(finger("pointerdown", 8, 300), start);
    assert.equal(finger("pointermove", 8, 390), start);
    assert.equal(finger("pointerup", 7, 200), start);
    assert.equal(finger("pointercancel", 8, 390), start);
    assert.equal(finger("pointerdown", 9, 200), "Level 5.0");
    assert.equal(finger("pointercancel", 9, 200), start);
});

onPage("consecutive pointer samples coalesce without delaying a release or crossing fingers", {}, page => {
    const calls = [], original = MosaicModule.prototype.call;
    MosaicModule.prototype.call = function(name, ...args) {
        if (name.startsWith("push_")) calls.push([name, ...args]);
        return original.call(this, name, ...args);
    };
    try {
        for (let x = 1; x <= 4; x++) page.pointer("pointermove", x, 20);
        assert.deepEqual(calls, []);
        page.pass();
        assert.deepEqual(calls.splice(0), [["push_pointer_move", 4, 20]]);
        const finger = (type, x, timeStamp, pointerId = 7) =>
            page.pointer("pointer" + type, x, 20, { pointerType: "touch", pointerId, timeStamp });
        finger("down", 10, 100);
        page.settle();
        for (let i = 1; i <= 20; i++) finger("move", i % 2 ? 10.2 : 9.8, 100 + i * 4);
        assert.equal(page.busy, false);
        assert.deepEqual(calls.splice(0), [["push_touch", 7, 0, 10, 20, 0.1]]);
        for (let i = 1; i <= 4; i++) finger("move", 10 + i, 180 + i * 4);
        assert.equal(calls.length, 0);
        page.pass();
        assert.deepEqual(calls.splice(0), [["push_touch", 7, 1, 14, 20, 0.196]]);
        finger("move", 15, 200);
        finger("down", 30, 204, 8);
        finger("move", 32, 208, 8);
        finger("up", 32, 212, 8);
        finger("up", 15, 216);
        assert.deepEqual(calls.map(c => c.slice(1, 4)), [[7, 1, 15], [8, 0, 30], [8, 1, 32], [8, 2, 32], [7, 2, 15]]);
    } finally { MosaicModule.prototype.call = original; }
});

onPage("pagehide and visibility independently suspend RAF and caret timers", {}, page => {
    const hint = page.lines.find(l => l.text === "Type a title");
    page.click(hint.x + 2, hint.y - 2);
    page.settle();
    assert.ok(Number.isFinite(page.wake));
    document.hidden = true;
    page.send(document, "visibilitychange");
    assert.equal(page.wake, Infinity);
    page.app.navigate("/asleep");
    assert.equal(page.pass(5000), 0);
    page.send(page.window, "pagehide");
    document.hidden = false;
    page.send(document, "visibilitychange");
    assert.equal(page.pass(5000), 0);
    page.send(page.window, "pageshow");
    assert.equal(page.pass(), 1);
    assert.equal(page.app.route, "/asleep");
    page.pointer("pointermove", 10, 20);
    assert.ok(page.busy);
    page.send(page.window, "pagehide");
    assert.equal(page.pass(1000), 0);
    page.send(page.window, "pageshow");
    page.settle();
    assert.ok(Number.isFinite(page.wake));
});
