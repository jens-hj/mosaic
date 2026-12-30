import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { checkBackend, QUAD_FLOATS } from "./mosaic_gpu_contract.js";
import { openPage } from "./test_page.mjs";
import { MosaicModule, drainEffects, mountMosaicHost } from "./mosaic_host.js";
import { createRenderer } from "./mosaic_renderer.js";
import {
    ABI_VERSION, BACKDROP, COPY_TEXT, DRAW_QUAD_BATCH, OPEN_URL, RELEASE_QUAD_BATCH,
    TEXT, TEXT_MASK, UPLOAD_QUAD_BATCH, decodeCommands,
} from "./mosaic_stream.js";
import { rasterTextMask } from "./mosaic_text.js";

const key = [0x3210, 0x7654, 0xba98, 0xfedc], id = 0xfedcba9876543210n;
const record = (op, ...words) => [op, words.length + 3, 0, ...words];
const decode = (words, pool = "") => Array.from(decodeCommands(new Float32Array(words), new TextEncoder().encode(pool)));
const upload = record(UPLOAD_QUAD_BATCH, ...key, ...key, 1, 0, ...Array.from({ length: 16 }, (_, i) => i));
const draw = record(DRAW_QUAD_BATCH, ...key, ...key, 1, 2, 30, 40, 4, 5, 6, 7,
    1, 1, 1, 1, 0, 0, 0, 1, 80, 0.5, 3, 0.75, 1, 0.25, 1, 2, 0.5);
const release = record(RELEASE_QUAD_BATCH, ...key);

test("v5 quad records use exact ids, borrowed 64-byte instances and shared draw fields", () => {
    assert.equal(ABI_VERSION, 5);
    const words = new Float32Array([...upload, ...draw, ...release]);
    const [u, d, r] = decodeCommands(words, new Uint8Array());
    assert.deepEqual([u.id, u.revision, u.count, u.instances.length], [id, id, 1, QUAD_FLOATS]);
    assert.equal(u.instances.buffer, words.buffer);
    assert.deepEqual([...u.instances], Array.from({ length: 16 }, (_, i) => i));
    assert.deepEqual(d, { op: DRAW_QUAD_BATCH, id, revision: id, bounds: [1, 2, 30, 40],
        origin: [4, 5], lightPos: [6, 7], lightColor: [1, 1, 1, 1], groutColor: [0, 0, 0, 1],
        lightHeight: 80, ambient: 0.5, time: 3, progress: 0.75, bevel: 1, gloss: 0.25,
        shadowOffset: [1, 2], bloom: 0.5 });
    assert.deepEqual(r, { op: RELEASE_QUAD_BATCH, id });
    assert.throws(() => decode([...upload.slice(0, 11), 2, ...upload.slice(12)]), /quad count/);
    assert.throws(() => decode(record(RELEASE_QUAD_BATCH, 0, 65536, 0, 0)), RangeError);
});

test("v5 masks decode UTF-8 and return fitted A8 coverage with nonzero ink bounds", () => {
    const [request] = decode(record(TEXT_MASK, ...key, 3, 0, 2, 0, 18, 550, 0, 0, 0, 0, 4, 0, 4, 0, 2, 0), "Monoé");
    assert.deepEqual(request, { op: TEXT_MASK, key: id, width: 3, height: 2,
        font: { family: "Mono", size: 18, weight: 550, italic: 0, spacing: 0 }, text: "é" });
    const data = new Uint8Array(24);
    data[7] = 127;
    data[23] = 255;
    const calls = [], ctx = {
        measureText: () => ({ actualBoundingBoxLeft: -1, actualBoundingBoxRight: 17,
            actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 }),
        setTransform(...args) { calls.push(args); },
        fillText(...args) { calls.push(args); },
        getImageData: () => ({ data }),
    };
    const mask = rasterTextMask(request, { getContext: () => ctx });
    assert.deepEqual(calls, [[.125, 0, 0, .125, 1, 0], ["é", -1, 12]]);
    assert.deepEqual([...mask.alpha], [0, 127, 0, 0, 0, 255]);
    assert.deepEqual(mask.ink, [1, 0, 2, 2]);
    assert.equal(ctx.font, '550 18px "Mono"');
    data.fill(0);
    assert.deepEqual(rasterTextMask(request, { getContext: () => ctx }).ink, [0, 0, 0, 0]);
});

test("trusted gestures start URL and clipboard effects synchronously, then acknowledge by id", async () => {
    const effects = decode([
        ...record(OPEN_URL, ...key, 0, 0, 2, 0, 1),
        ...record(COPY_TEXT, 2, 0, 0, 0, 2, 0, 2, 0),
        ...record(OPEN_URL, 3, 0, 0, 0, 4, 0, 12, 0, 0),
    ], "/aéjavascript:x");
    let drained = 0, copied, opened;
    const app = { requests(name) { assert.equal(name, "take_effects"); drained++; return effects; } };
    const page = {
        location: { href: "https://example.org/" },
        open: () => ({ location: { replace(url) { opened = url; } } }),
        navigator: { clipboard: { async writeText(text) { copied = text; } } },
    };
    const results = [], done = (...args) => results.push(args);
    drainEffects({ isTrusted: false }, app, done, page);
    assert.equal(drained, 0);
    drainEffects({ isTrusted: true }, app, done, page);
    assert.equal(opened, "https://example.org/a");
    assert.equal(copied, "é");
    assert.deepEqual(results, [[id, true], [3n, false]]);
    await Promise.resolve();
    assert.deepEqual(results.at(-1), [2n, true]);
    page.open = () => null;
    page.navigator.clipboard.writeText = async () => { throw new Error("permission denied"); };
    drainEffects({ isTrusted: true }, app, done, page);
    await Promise.resolve();
    assert.deepEqual(results.slice(3), [[id, false], [3n, false], [2n, false]]);
});

test("both GPU kinds share resize, quad submission, loss, restore and disposal", async t => {
    const old = globalThis.document;
    t.after(() => { globalThis.document = old; });
    const calls = [];
    globalThis.document = { createElement: () => ({}) };
    const ctx = { setTransform() {}, drawImage() { calls.push("blit"); } };
    const canvas = { width: 800, height: 600, getContext: () => ctx };
    let lose, generation = 0;
    const renderer = await createRenderer(canvas, {
        async initGpu(target, onLost) {
            lose = onLost;
            return {
                kind: generation++ ? "webgl2" : "webgpu", capabilities: { quadBatches: true, easedRim: true },
                resize(w, h, dpr) { calls.push([w, h, dpr]); target.width = w; target.height = h; },
                drawBoxes() {}, drawBackdrop() {},
                uploadQuadBatch(k, rev, data, count) { calls.push([k, rev, data.length, count]); },
                drawQuadBatch(cmd, w, h, dpr) { calls.push([cmd.id, w, h, dpr]); },
                releaseQuadBatch(k) { calls.push(k); },
                isLost: () => false, dispose() { calls.push("dispose"); },
            };
        },
        onRestore() { calls.push("restore"); },
    });
    assert.equal(renderer.kind, "webgpu");
    renderer.draw(new Float32Array([...upload, ...draw, ...release]), new Uint8Array(), new Uint8Array(), 2);
    assert.deepEqual(calls, [[800, 600, 2], [id, id, 16, 1], [id, 400, 300, 2], "blit", id]);
    await lose();
    assert.equal(renderer.kind, "webgl2");
    renderer.destroy();
    assert.deepEqual(calls.slice(-3), ["dispose", "restore", "dispose"]);
    assert.throws(() => checkBackend({ kind: "webgpu", capabilities: { quadBatches: true, easedRim: true } }), /resize/);
});

test("built proof keeps 4000 quads across measurement, commits once and replays after loss", async t => {
    const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
    const { instance } = await WebAssembly.instantiate(await readFile(wasm));
    const app = new MosaicModule(instance.exports);
    app.open(800, 500, true);
    t.after(() => app.close());
    const frame = meta => {
        const { words, pool } = app.frame(meta);
        return Array.from(decodeCommands(words, pool));
    };
    app.call("set_time", 0);
    const initial = app.tick(0);
    assert.ok(initial.unmeasured > 0);
    assert.equal(frame(initial).find(c => c.op === UPLOAD_QUAD_BATCH).count, 4000);
    app.measure(runs => new Float32Array(runs.flatMap(({ text }) =>
        [14, 4, [...text].length, 0, ...[...text].flatMap(() => [1, 8])])));
    const settled = frame(app.tick(0));
    const batch = settled.find(c => c.op === UPLOAD_QUAD_BATCH);
    assert.equal(batch.instances.byteLength, 256000);
    assert.equal(batch.id, id);
    assert.deepEqual(settled.find(c => c.op === DRAW_QUAD_BATCH).bounds, [0, 0, 800, 500]);
    assert.ok(settled.filter(c => c.op === TEXT).length >= 2);
    const lens = settled.find(c => c.op === BACKDROP);
    assert.equal(lens.easePx, Math.fround(2.4));
    assert.deepEqual(lens.rect, [300, 150, 200, 200]);
    app.call("commit_frame");
    app.call("set_time", 1);
    const moved = frame(app.tick(0.016));
    assert.ok(!moved.some(c => c.op === UPLOAD_QUAD_BATCH));
    assert.ok(moved.find(c => c.op === BACKDROP).rect[0] > lens.rect[0]);
    app.call("reset_quad_batches");
    app.call("set_reduced_motion", 1);
    const meta = app.tick(0);
    const replay = frame(meta);
    assert.equal(replay.find(c => c.op === UPLOAD_QUAD_BATCH).count, 4000);
    assert.deepEqual(replay.find(c => c.op === BACKDROP).rect, lens.rect);
    assert.equal(meta.redraw, false);
    app.call("commit_frame");
    assert.deepEqual(app.requests("take_effects"), []);
    assert.equal(app.call("effect_result", 1n, 1), 0);
    assert.equal(app.call("supply_text_mask", 1n, 1, 1, 0, 0, 1, 1, 0, 0), 0);
    assert.ok(app.send("set_source", ""));
    assert.ok(frame(app.tick(0)).some(c => c.op === RELEASE_QUAD_BATCH));
});

test("mounted proof flushes the wall and text before glass and reuploads on replacement", async t => {
    const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
    const calls = [];
    let lose;
    const initGpu = async (target, onLost) => {
        lose = onLost;
        return {
            kind: "webgl2", capabilities: { quadBatches: true, easedRim: true },
            resize(w, h) { target.width = w; target.height = h; },
            uploadQuadBatch(k, rev, data, count) {
                assert.deepEqual([k, rev, data.byteLength, count], [id, 1n, 256000, 4000]);
                calls.push("upload");
            },
            drawBoxes(data, w, h, dpr) {
                assert.deepEqual([data.length % 16, w, h, dpr], [0, 800, 500, 1]);
                calls.push("boxes");
            },
            drawQuadBatch() { calls.push("wall"); },
            drawBackdrop(cmd, source, crop, w, h, dpr) {
                assert.equal(cmd.easePx, Math.fround(2.4));
                assert.deepEqual([crop.x, crop.y, crop.width, crop.height, w, h, dpr], [0, 0, 800, 500, 800, 500, 1]);
                assert.ok(source.calls.some(([op, text]) => op === "fillText" && text === "Continue"));
                calls.push("lens");
            },
            releaseQuadBatch() {}, dispose() {}, isLost: () => false,
        };
    };
    const mount = (canvas, url, options) => mountMosaicHost(canvas, url, { ...options, proof: true, initGpu });
    const page = await openPage(mount, wasm, { width: 800, height: 500 });
    t.after(() => page.close());
    assert.deepEqual(calls, ["upload", "boxes", "wall", "boxes", "lens"]);
    calls.length = 0;
    page.pointer("pointermove", 40, 40);
    page.settle();
    assert.deepEqual(calls, ["boxes", "wall", "boxes", "lens"]);
    calls.length = 0;
    await lose();
    page.settle();
    assert.deepEqual(calls, ["upload", "boxes", "wall", "boxes", "lens"]);
});
