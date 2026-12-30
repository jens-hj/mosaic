import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MosaicModule } from "../../build/site/web/mosaic_host.js";
import {
    DRAW_SURFACE, DRAW_QUAD_BATCH, TEXT_MASK, UPLOAD_QUAD_BATCH, decodeCommands,
} from "../../build/site/web/mosaic_stream.js";

test("the staged landing module retains its wall, answers masks and routes input", async t => {
    const bytes = await readFile(new URL("../../build/site/landing.wasm", import.meta.url));
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const app = new MosaicModule(instance.exports);
    app.open(1440, 900);
    t.after(() => app.close());
    app.call("set_reduced_motion", 1);
    const frame = () => {
        const { words, pool } = app.frame(app.tick(0));
        const commands = Array.from(decodeCommands(words, pool));
        app.call("commit_frame");
        return commands;
    };
    const first = frame();
    const wall = first.find(c => c.op === DRAW_QUAD_BATCH);
    assert.ok(first.some(c => c.op === UPLOAD_QUAD_BATCH && c.id === wall.id));
    const masks = app.requests("measure_requests").filter(c => c.op === TEXT_MASK);
    assert.deepEqual(masks.map(m => m.text).sort(), ["Aa", "Mosaic"]);
    app.measure(runs => new Float32Array(runs.flatMap(({ text }) =>
        [14, 4, [...text].length, 0, ...[...text].flatMap(() => [1, 8])])), ({ width, height }) =>
        ({ ink: [0, 0, 0, 0], alpha: new Uint8Array(width * height) }));
    const settled = frame();
    assert.ok(!settled.some(c => c.op === UPLOAD_QUAD_BATCH && c.id === wall.id));
    assert.ok(!app.requests("measure_requests").some(c => c.op === TEXT_MASK));
    const lens = commands => commands.findLast(c => c.op === DRAW_SURFACE && c.glass && c.shadows.length && c.material[9] > 0).rect;
    const home = lens(settled);
    const [x, y, w, h] = home;
    app.call("push_pointer_down", x + w / 2, y + h / 2, 1, 1);
    app.call("push_pointer_move", x + w / 2 + 120, y + h / 2);
    assert.ok(lens(frame())[0] > x);
    app.call("push_pointer_up", x + w / 2 + 120, y + h / 2, 1);
    assert.equal(app.call("push_key_down", 27, 0), 1);
    assert.deepEqual(lens(frame()), home);
    app.send("sync_route", "#/start", -1);
    frame();
    assert.ok(frame().find(c => c.op === DRAW_QUAD_BATCH && c.id === wall.id)?.origin[1] < 0);
});
