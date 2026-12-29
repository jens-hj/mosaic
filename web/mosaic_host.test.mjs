// node --test web/mosaic_host.test.mjs
// Run just build-wasm first, or set MOSAIC_WASM to test another build.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { decodeCommands } from "./mosaic_host.js";

const record = (op, ...words) => [op, words.length + 2, ...words];
const color = [0, 0.5, 1, 1], rect = [3, 5, 80, 90], key = [0x3210, 0x7654, 0xba98, 0xfedc];
const outline = [...rect, 1, 2, 3, 4, 2, 2, 4, 4, 0.25];
const stroke = [2, -1, 15, 1, ...color];
const glass = [...outline, 6.5, 12, 20, 1.5, 0.5, 4, 0.75, ...color, 1, 0, 0, 0, ...stroke];

test("all scene records decode in order with UTF-8 byte spans and full-width keys", () => {
    const pool = new TextEncoder().encode("é🍒mono");
    const words = new Float32Array([
        ...record(1, ...color), ...record(12, ...key, 1, 1, 0, 0, 0, 0, 4, 0, 0, 0),
        ...record(13, ...key, 1, 1, 4, 0, 0, 0, 1, 0, 0, 0),
        ...record(4, ...outline, 1), ...record(6, 0.25, 1, ...rect),
        ...record(2, ...outline, 0, 2, 9, 11, 41, 55, 2, 2, 3, 0, ...color, 0.5, ...color, 1, ...color,
            1, ...stroke, 1, -3, 8, 4, 0, ...color),
        ...record(3, 2, 4, 17, 550, ...color, 0, 6, 0, 6, 4, 0, 0, 0, 0, 0, 0, 0, 1, ...color),
        ...record(8, ...glass), ...record(10, ...glass), ...record(9, ...key, ...rect, 0, 0, 1, 1, 0.125),
        ...record(11), ...record(7), ...record(5),
    ]);
    const result = Array.from(decodeCommands(words, pool));
    assert.deepEqual(result.map(r => r.op), [1, 12, 13, 4, 6, 2, 3, 8, 10, 9, 11, 7, 5]);
    assert.equal(result[2].offset, 4);
    assert.equal(result[3].inverted, 1);
    assert.deepEqual(result[4].bounds, rect);
    assert.deepEqual(result[5].fill.coords, [9, 11, 41, 55]);
    assert.equal(result[5].fill.stops[1].at, 0.5);
    assert.equal(result[5].strokes[0].offset, -1);
    assert.deepEqual(result[5].shadows[0].props, [-3, 8, 4, 0]);
    assert.equal(result[6].value, "é🍒");
    assert.equal(result[6].family, "mono");
    assert.equal(result[7].border.width, 2);
    assert.equal(result[8].index, 1.5);
    assert.equal(result[9].key, 0xfedcba9876543210n);
});

test("bad lengths cannot cross a record boundary or stall the decoder", () => {
    for (const words of [[1], [1, 0], [1, 2, 7, 2], [1, 100], [3, 12, ...rect, ...color, 0, 5]]) {
        assert.throws(() => Array.from(decodeCommands(words, new Uint8Array())), RangeError);
    }
});

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
test("WASM host retains focus and text across frames, reloads and disposes the tree",
    { skip: process.env.MOSAIC_WASM === undefined && !existsSync(wasm) }, async () => {
        const { instance } = await WebAssembly.instantiate(await readFile(wasm), {});
        const e = instance.exports;
        e.__wasm_call_ctors?.();
        assert.equal(e.mosaic_web_cmd_stride(), 24);
        const handle = e.mosaic_web_create(640, 480);
        const alloc = n => e.blood_alloc(Math.max(1, n), 16) >>> 0;
        const meta = alloc(44);
        function send(fn, value) {
            const input = new TextEncoder().encode(value);
            const ptr = alloc(input.length);
            try {
                new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
                return fn(handle, ptr, input.length);
            } finally {
                e.blood_free(ptr, Math.max(1, input.length));
            }
        }
        function frame() {
            assert.ok(e.mosaic_web_tick_and_encode(handle, 0.016, meta, 11));
            const [n, bytes, pixels, , , wantsInput] = new Float32Array(e.memory.buffer, meta, 11);
            const w = alloc(n * 4), t = alloc(bytes), p = alloc(pixels);
            try {
                assert.equal(e.mosaic_web_copy_frame(handle, w, n - 1, t, bytes, p, pixels), 0);
                assert.ok(e.mosaic_web_copy_frame(handle, w, n, t, bytes, p, pixels));
                const scene = Array.from(decodeCommands(new Float32Array(e.memory.buffer, w, n),
                    new Uint8Array(e.memory.buffer, t, bytes)));
                return { scene, wantsInput };
            } finally {
                for (const [ptr, size] of [[w, n * 4], [t, bytes], [p, pixels]]) e.blood_free(ptr, Math.max(1, size));
            }
        }
        try {
            e.mosaic_web_push_resize(handle, 700, 500, 2);
            const { scene } = frame();
            assert.ok(scene.some(s => s.value === "Mosaic"));
            assert.ok(scene.some(s => s.op === 8));

            const hint = scene.find(s => s.value === "Type a title");
            assert.ok(hint);
            assert.ok(e.mosaic_web_push_pointer_down(handle, hint.x + 2, hint.y + 2, 1, 0.1));
            e.mosaic_web_push_pointer_up(handle, hint.x + 2, hint.y + 2, 1);
            assert.equal(frame().wantsInput, 1);
            assert.ok(send(e.mosaic_web_push_text_input, "Åβ"));
            assert.ok(frame().scene.some(s => s.value === "Åβ"));
            e.mosaic_web_blur(handle);
            const blurred = frame();
            assert.equal(blurred.wantsInput, 0);
            assert.ok(blurred.scene.some(s => s.value === "Åβ"));

            assert.ok(send(e.mosaic_web_set_source, 'text "Reloaded"'));
            assert.equal(send(e.mosaic_web_set_source, "row {"), 0);
            assert.ok(frame().scene.some(s => s.value === "Reloaded"));
            assert.ok(send(e.mosaic_web_set_source, ""));
            assert.ok(frame().scene.some(s => s.value === "Mosaic"));
        } finally {
            e.mosaic_web_destroy(handle);
            e.blood_free(meta, 44);
        }
    });
