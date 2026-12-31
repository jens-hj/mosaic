// Run just build-site first. Exercise DOM capture, WASM gestures and the emitted light together.
import assert from "node:assert/strict";
import test from "node:test";
import { mountMosaicHost } from "./mosaic_host.js";
import { openPage } from "./test_page.mjs";

test("the wall follows a finger before and during pan without activating a link", async t => {
    let wall, uploads = 0;
    const initGpu = async () => ({
        kind: "webgl2", capabilities: { quadBatches: true, easedRim: true },
        resize() {}, drawBoxes() {}, drawBackdrop() {}, releaseQuadBatch() {}, dispose() {}, isLost: () => false,
        uploadQuadBatch() { uploads++; },
        drawQuadBatch(cmd) {
            if (!wall || cmd.id === wall.id) wall = cmd;
        },
    });
    const mount = (canvas, url, options) => mountMosaicHost(canvas, url, { ...options, initGpu });
    const wasm = new URL("../build/site/landing.wasm", import.meta.url);
    const page = await openPage(mount, wasm, { width: 393, height: 852, reducedMotion: false });
    t.after(() => page.close());
    // Slow samples keep the link test independent of the test runner's speed and fling velocity.
    let timeStamp = 0;
    const finger = (type, x, y) => page.pointer("pointer" + type, x, y, {
        pointerType: "touch", pointerId: 7, timeStamp: timeStamp += 120,
    });
    const check = (x, y) => {
        assert.equal(page.pass(), 1);
        assert.ok(Math.abs(wall.lightPos[0] + wall.origin[0] - x) < 0.001);
        assert.ok(Math.abs(wall.lightPos[1] + wall.origin[1] - y) < 0.001);
    };
    const top = wall.origin[1], initialUploads = uploads;
    finger("down", 30, 300);
    check(30, 300);
    finger("move", 300, 300);
    check(300, 300);
    assert.equal(wall.origin[1], top);
    finger("up", 300, 300);
    check(300, 300);
    finger("down", 30, 300);
    finger("move", 31, 265);
    check(31, 265);
    finger("move", 48, 240);
    finger("move", 53, 200);
    check(53, 200);
    assert.equal(wall.origin[1], top - 100);
    finger("cancel", 0, 0);
    check(53, 200);
    page.settle();
    // Pan a link just far enough to capture. The lift still hits the same button.
    const { x, y } = page.lines.find(l => l.text === "Get started");
    finger("down", x, y);
    finger("move", x, y - 10);
    check(x, y - 10);
    finger("up", x, y - 10);
    check(x, y - 10);
    finger("leave", 0, 0);
    page.settle();
    assert.equal(uploads, initialUploads);
    assert.equal(page.busy, false);
    assert.equal(page.history.length, 1);
    // A real tap on that same button still navigates.
    const link = page.lines.find(l => l.text === "Get started");
    finger("down", link.x, link.y);
    finger("up", link.x, link.y);
    page.pass();
    assert.equal(page.history.length, 2);
});

test("a finger pulls the pill of the install card sideways without scrolling, and scrolls from it upward", async t => {
    const page = await openPage(mountMosaicHost, new URL("../build/site/landing.wasm", import.meta.url),
        { width: 393, height: 852, reducedMotion: false });
    t.after(() => page.close());
    page.app.navigate("/start");
    page.settle();
    let timeStamp = 0;
    const finger = (type, x, y) => {
        page.pointer("pointer" + type, x, y, { pointerType: "touch", pointerId: 7, timeStamp: timeStamp += 16 });
        page.pass();
    };
    const find = text => page.lines.find(l => l.text === text);
    const nix = find("Nix"), quick = find("Quick install");
    const step = (quick.x + 30 - nix.x) / 20;
    finger("down", nix.x, nix.y);
    // The finger may stray up and down once it has the pill.
    for (let i = 1; i <= 20; i++) finger("move", nix.x + step * i, nix.y - i * 2);
    page.settle();
    assert.equal(find("Nix").y, nix.y);
    assert.ok(!find("Install the CLI"));
    finger("up", quick.x + 30, nix.y - 40);
    page.settle();
    assert.ok(find("Install the CLI"));
    assert.equal(find("Nix").y, nix.y);
    assert.equal(page.busy, false);
    finger("down", quick.x, quick.y);
    for (let i = 1; i <= 5; i++) finger("move", quick.x + i, quick.y + i * 12);
    assert.equal(find("Quick install").y, quick.y + 60);
    finger("cancel", 0, 0);
    page.settle();
    assert.ok(find("Install the CLI"));
});
