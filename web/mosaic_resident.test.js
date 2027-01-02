// node --test web/mosaic_resident.test.js, with MOSAIC_WASM as in mosaic_host.test.mjs.
// The engines that draw whole frames on the visible canvas: what the compositor hands them, how
// much a frame costs, and what happens when the GPU goes. Recording contexts stand in for the
// browser, so what the shaders draw has to be looked at in one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { COVER, GLASS, ITEMS, ITEM_WORDS, PAINT, PAINTED, PATIENCE, QUADS, SCRATCH_HEIGHT, SCRATCH_WIDTH, SurfacePool, pageSize } from "./mosaic_gpu_contract.js";
import { mountMosaicHost } from "./mosaic_host.js";
import { decode, isNative, maskAlpha, maskCoverage, packPaint, samplePaint, solidOf } from "./mosaic_paint.js";
import { ATLAS_BYTES, Atlas, Compositor, createRenderer } from "./mosaic_renderer.js";
import { FRAGMENT_SHAPE, FrameDecoder, decodeCommands } from "./mosaic_stream.js";
import { BLUR_TAPS, GLASS_WGSL, RESIDENT_WGSL, blurLevel, blurWeights, openWebGpu } from "./mosaic_web.js";
import { openPage } from "./test_page.mjs";

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
const skip = existsSync(wasm) ? false : "build/mosaic_web.wasm is missing, run just build-wasm";

// ---- streams ----

const num = v => [v & 0xffff, Math.floor(v / 65536)];
const key = id => [0n, 16n, 32n, 48n].map(s => Number(BigInt(id) >> s & 0xffffn));

/** Encodes records in the words of the ABI, see web/ABI.md. */
class Frame {
    words = [];
    pool = [];
    pixels = [];

    rec(op, ...content) {
        const flat = content.flat(Infinity);
        this.words.push(op, ...num(flat.length + 3), ...flat);
        return this;
    }
    str(s) {
        const bytes = [...new TextEncoder().encode(s)], at = this.pool.length;
        this.pool.push(...bytes);
        return [...num(at), ...num(bytes.length)];
    }
    list(items, encode) { return [...num(items.length), ...items.map(encode)]; }
    paint(p) {
        if (!p) return [0];
        if (p.kind === 1) return [1, p.color];
        if (p.kind === 7) return [7, p.coords, p.cols, p.rows, p.space ?? 0, this.list(p.colors, c => c)];
        if (p.kind === 8) return [8, this.list(p.layers, l => [l.blend ?? 0, l.opacity ?? 1, this.paint(l.paint)])];
        return [p.kind, p.coords, p.space ?? 0, p.extend ?? 0, this.list(p.stops, ({ at, color }) => [at, color])];
    }
    stroke({ width, offset = 0, edges = 15, paint }) { return [width, offset, edges, this.paint(paint)]; }
    outline({ rect, radii = [0, 0, 0, 0], exps = [2, 2, 2, 2], rotation = 0 }) { return [rect, radii, exps, rotation]; }

    clear(color = [0, 0, 0, 1]) { return this.rec(1, color); }
    shape(s) {
        const { geometry = 0, start = 0, sweep = 2 * Math.PI, cap = 0, join = 1, miter = 4, evenOdd = 0 } = s;
        const extra = geometry === 1 ? [start, sweep, cap] : geometry === 2 ? [cap, join, miter, evenOdd,
            this.list(s.contours, c => [c.closed ?? 1, this.list(c.points, p => p)])] : [];
        const prefix = s.fragment ? [FRAGMENT_SHAPE, num(s.fragment.id), s.fragment.params] : [2];
        return this.rec(...prefix, this.outline(s), geometry, extra, this.paint(s.fill),
            this.list(s.strokes ?? [], x => this.stroke(x)), this.list(s.shadows ?? [], x => [x.props, x.color]));
    }
    text(text, x, y, { size = 16, color = [1, 1, 1, 1], paint = { kind: 1, color }, rotation = 0 } = {}) {
        return this.rec(3, x, y, rotation, size, 400, 0, 0, this.str("Sans"), 8 * text.length, 20, this.paint(paint),
            this.list([text], t => [this.str(t), 0, 15, 8 * t.length]), num(0));
    }
    clip(s) { return this.rec(4, this.outline(s), s.inverted ?? 0); }
    popClip() { return this.rec(5); }
    layer({ opacity = 1, bounds = null, masks = [] } = {}) {
        return this.rec(6, opacity, +!!bounds, bounds ?? [0, 0, 0, 0], this.list(masks, m => [m.rect, key(m.key ?? 0),
            m.uv ?? [0, 0, 1, 1], m.opacity ?? 1, m.inverted ?? 0, m.luminance ?? 0, m.composite ?? 0, this.paint(m.paint)]));
    }
    popLayer() { return this.rec(7); }
    glass(s, op = 8) {
        return this.rec(op, this.outline(s), s.behind ?? 0, s.sigma ?? 0, s.scale ?? 1, s.translate ?? [0, 0], s.bezel ?? 0,
            s.thickness ?? 0, 1.5, 0, 4, [0, 1, 1, 0], [0, 0], 0, 0.5, num(0), s.tint ?? [0, 0, 0, 0],
            s.border ? [1, this.stroke(s.border)] : [0], 0);
    }
    foreground(s) { return this.glass(s, 10); }
    popForeground() { return this.rec(11); }
    image(id, rect) { return this.rec(9, key(id), rect, [0, 0, 1, 1], 0); }
    upload(id, width, height, bytes) {
        const at = this.pixels.length;
        this.pixels.push(...bytes);
        return this.rec(12, key(id), width, height, key(at), key(bytes.length));
    }
    batch(id, revision, quads) { return this.rec(15, key(id), key(revision), num(quads.length), quads); }
    quads(id, revision, bounds, light = [50, 50]) {
        return this.rec(16, key(id), key(revision), bounds, [0, 0], light, [1, 1, 1, 1], [0.1, 0.1, 0.1, 1],
            160, 0.35, 0, 1, 1.5, 0.5, [1, 2], 0.2);
    }
    done() { return [new Float32Array(this.words), new Uint8Array(this.pool), new Uint8Array(this.pixels)]; }
}

const solid = (r, g, b, a = 1) => ({ kind: 1, color: [r, g, b, a] });
const STOPS = [{ at: 0, color: [1, 0.05, 0.02, 1] }, { at: 0.4, color: [0.02, 0.6, 0.1, 0.3] }, { at: 1, color: [0.03, 0.1, 0.9, 0.8] }];
const glow = { kind: 8, layers: [
    { blend: 0, opacity: 1, paint: { kind: 4, coords: [100, 80, 90, 40], space: 0, extend: 0, stops: STOPS } },
    { blend: 256, opacity: 0.6, paint: { kind: 4, coords: [60, 60, 50, 50], space: 2, extend: 0, stops: STOPS } },
    { blend: 512, opacity: 0.9, paint: { kind: 2, coords: [0, 0, 200, 0], space: 1, extend: 2, stops: STOPS } },
] };

// ---- the browser ----

function setGlobals(t, values) {
    for (const [name, value] of Object.entries(values)) {
        const old = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
        t.after(() => {
            if (old) Object.defineProperty(globalThis, name, old);
            else delete globalThis[name];
        });
    }
}

class ImageData {
    constructor(width, height) { Object.assign(this, { width, height, data: new Uint8ClampedArray(4 * width * height) }); }
}

function context2d(canvas) {
    const calls = [], props = { canvas, calls, filter: "none" };
    return new Proxy(props, {
        get: (_, name) => name in props ? props[name] : (...args) => {
            calls.push([name, ...args]);
            if (name === "measureText") return { width: 8 * args[0].length, actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: 8 * args[0].length, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
            if (name === "getImageData") return new ImageData(args[2], args[3]);
            if (name === "getTransform") return {};
            return { addColorStop() {}, setTransform() {} };
        },
        set(_, name, value) { props[name] = value; return true; },
    });
}

/** Records the calls of a WebGL2 context, which has the uniforms that its shaders declare. */
function contextGl(canvas, attributes, { float = true } = {}) {
    const calls = [], programs = [];
    let lost = false, made = 0;
    const own = {
        canvas, calls, attributes, programs,
        log: name => calls.filter(c => c[0] === name).map(c => c.slice(1)),
        /** Loses the context like a GPU reset does. */
        lose() {
            lost = true;
            canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        },
        restore() {
            lost = false;
            canvas.dispatchEvent(new Event("webglcontextrestored"));
        },
        isContextLost: () => lost,
        getError: () => 0, NO_ERROR: 0,
        getParameter: name => name === "MAX_TEXTURE_SIZE" ? 8192 : null,
        getExtension: name => name === "WEBGL_lose_context" ? { loseContext: () => own.lose() } : float === true || float === name ? {} : null,
        checkFramebufferStatus: () => "FRAMEBUFFER_COMPLETE",
        readPixels(x, y, w, h, format, type, pixel) { pixel.set([255, 0, 0, 255]); },
        shaderSource(shader, source) { shader.source = source; },
        attachShader(p, shader) { (p.shaders ??= []).push(shader); },
        linkProgram(p) {
            programs.push(p);
            p.names = [...new Set(p.shaders.flatMap(s => [...s.source.matchAll(/uniform (?:\w+ )?\w+ ([^;]+);/g)])
                .flatMap(m => m[1].split(", ")).map(name => name.replace(/\[\w+\]/, "[0]")))];
        },
        getShaderParameter: () => true,
        getProgramParameter: (p, name) => name === "ACTIVE_UNIFORMS" ? p.names.length : true,
        getActiveUniform: (p, i) => ({ name: p.names[i] }),
        getUniformLocation: (p, name) => ({ p, name }),
    };
    return new Proxy(own, {
        get(_, name) {
            if (typeof name !== "string" || (name in own && (typeof own[name] !== "function" || ["log", "lose", "restore"].includes(name)))) return own[name];
            if (/^[A-Z_0-9]+$/.test(name)) return name;
            return (...args) => {
                calls.push([name, ...args]);
                // Nothing can be made in a context that is gone.
                if (name.startsWith("create")) return lost ? null : { type: name.slice(6), id: ++made };
                return own[name]?.(...args);
            };
        },
    });
}

/** A document whose canvases keep the first kind of context that they gave out, like real ones do. */
function browser(t, { webgl = true, gpu, float, canvas2d = true } = {}) {
    const canvases = [];
    function createElement() {
        const canvas = Object.assign(new EventTarget(), {
            width: 300, height: 150, dataset: {}, kind: null, context: null, attempts: [], parentNode: null,
            getContext(kind, attributes) {
                canvas.attempts.push(kind);
                if (canvas.kind) return canvas.kind === kind ? canvas.context : null;
                const context = kind === "2d" ? canvas2d && context2d(canvas) : kind === "webgl2" ? webgl && contextGl(canvas, attributes, { float }) :
                    kind === "webgpu" ? gpu?.context(canvas) : null;
                if (!context) return null;
                canvas.kind = kind;
                return canvas.context = context;
            },
            cloneNode() { return Object.assign(createElement(), { width: canvas.width, height: canvas.height }); },
            replaceWith(other) {
                other.parentNode = canvas.parentNode;
                canvas.parentNode = null;
                canvas.replacement = other;
            },
            focus() { document.activeElement = canvas; },
        });
        canvases.push(canvas);
        return canvas;
    }
    const document = { createElement, activeElement: null };
    setGlobals(t, { document, ImageData, DOMMatrix: class { translate() { return this; } scale() { return this; } }, navigator: gpu ? { gpu } : {} });
    const visible = Object.assign(createElement(), { width: 800, height: 600, parentNode: {} });
    return { canvases, visible, document, others: () => canvases.filter(c => c !== visible) };
}

/** An engine that keeps the frames it gets. Lists are copied, because the compositor uses them again. */
function recorder() {
    const engine = {
        kind: "webgl2", frames: [], stamps: [], pages: [], dropped: [], pictures: [], batches: [], lost: false,
        isLost: () => engine.lost, dispose() { engine.lost = true; },
        createPage(color) {
            const [width, height] = pageSize(color), page = { width, height, id: engine.pages.length };
            engine.pages.push(page);
            return page;
        },
        dropPage(page) { engine.dropped.push(page.id); },
        createPicture(width, height, bytes) { engine.pictures.push({ width, height, bytes }); return engine.pictures.at(-1); },
        dropPicture() {},
        stamp(_, width, height, moves) { engine.stamps.push({ width, height, moves: moves.map(m => ({ ...m })) }); },
        uploadQuadBatch(...args) { engine.batches.push(args); },
        releaseQuadBatch() {},
        render(frame) { engine.frames.push({ ...frame, words: frame.words.slice(), items: frame.items.slice() }); },
        get frame() { return engine.frames.at(-1); },
        items(draw, { items } = engine.frame) {
            const size = 4 * ITEM_WORDS;
            return Array.from({ length: draw.count }, (_, i) => Array.from(items.subarray((draw.first + i) * size, (draw.first + i + 1) * size)));
        },
    };
    return engine;
}

function compose(t) {
    browser(t);
    const engine = recorder(), reduced = [], media = { images: new Map(), glyphs: new Map(), revision: 0 };
    const compositor = new Compositor(media, message => { if (message) reduced.push(message); });
    compositor.engine = engine;
    return { engine, compositor, reduced, draw: (frame, dpr = 1) => compositor.draw(...frame.done(), 800 * dpr, 600 * dpr, dpr) };
}

/** A page like the landing one: text, a painted card, icons, a layer, lit tiles and glass over them. */
function page(scroll = 0) {
    const f = new Frame().clear([0.01, 0.01, 0.02, 1]);
    f.batch(7, 1, [Array(16).fill(0.5)]);
    f.shape({ rect: [20, 40 - scroll, 300, 200], radii: [16, 16, 16, 16], fill: { ...glow, layers: glow.layers.map(l =>
        ({ ...l, paint: { ...l.paint, coords: l.paint.coords.map((v, i) => i === 1 || (i === 3 && l.paint.kind === 2) ? v - scroll : v) } })) },
        shadows: [{ props: [0, 8, 24, 0], color: [0, 0, 0, 0.5] }] });
    f.text("Mosaic", 30, 60 - scroll).text("draws once", 30, 90 - scroll, { size: 24 });
    f.quads(7, 1, [400, 100 - scroll, 200, 150]);
    f.layer({ opacity: 0.5 }).shape({ rect: [50, 300 - scroll, 100, 50], fill: solid(1, 0, 0) }).popLayer();
    f.glass({ rect: [100, 80, 200, 200], radii: [100, 100, 100, 100], sigma: 0, scale: 1.2, bezel: 40, thickness: 60 });
    f.glass({ rect: [350, 80, 200, 100], radii: [20, 20, 20, 20], sigma: 8, tint: [1, 1, 1, 0.1], border: { width: 1, offset: -0.5, paint: solid(1, 1, 1, 0.4) } });
    return f;
}

// ---- frames without a canvas in between ----

test("frames stay on the GPU of the visible canvas, and a warm one allocates and checks nothing", async t => {
    const { visible, canvases, others } = browser(t);
    const renderer = await createRenderer(visible), gl = visible.context;
    assert.equal(renderer.kind, "webgl2");
    assert.equal(renderer.canvas, visible);
    // The engine was tried on a canvas that nobody sees. The visible one was only asked for what it got.
    assert.deepEqual(visible.attempts, ["webgl2"]);
    assert.ok(others().some(c => c.kind === "webgl2" && c.context.isContextLost()));
    assert.equal(gl.attributes.preserveDrawingBuffer, false);
    assert.equal(gl.attributes.antialias, false);

    const draw = scroll => renderer.draw(...page(scroll).done(), 1);
    for (const scroll of [0, 0, 1, 2, 3, 4, 5, 6]) draw(scroll);
    const before = gl.calls.length, sprites = renderer.stats.sprites, drawn = canvases.map(c => c.context?.calls?.length);
    const frames = 12;
    for (let i = 0; i < frames; i++) assert.deepEqual(draw(7 + 3 * i), ["Mosaic", "draws once"]);
    const warm = gl.calls.slice(before), count = name => warm.filter(c => c[0] === name).length;
    assert.equal(count("checkFramebufferStatus"), 0);
    assert.equal(count("texStorage2D"), 0);
    assert.equal(count("createFramebuffer") + count("createTexture") + count("deleteTexture"), 0);
    assert.equal(count("getError") + count("getParameter") + count("readPixels") + count("getUniformLocation"), 0);
    // The page reaches the screen in one copy per frame, and nothing else touches the screen.
    const shown = warm.filter(c => c[0] === "blitFramebuffer"), screen = warm.filter(c => c[0] === "bindFramebuffer" && c[2] === null);
    assert.equal(shown.length, frames);
    assert.equal(screen.length, frames);
    assert.deepEqual(shown[0].slice(1), [0, 0, 800, 600, 0, 600, 800, 0, "COLOR_BUFFER_BIT", "NEAREST"]);
    // Uploads are the lists of the frame, never pictures of a canvas.
    assert.ok(warm.filter(c => c[0] === "texSubImage2D").every(c => ArrayBuffer.isView(c[9])));
    assert.equal(renderer.stats.sprites, sprites);
    assert.deepEqual(canvases.map(c => c.context?.calls?.length).filter((_, i) => canvases[i].kind === "2d"),
        drawn.filter((_, i) => canvases[i].kind === "2d"));
    for (const c of canvases) if (c.kind === "2d") {
        assert.ok(c.width <= SCRATCH_WIDTH && c.height <= SCRATCH_HEIGHT);
        for (const name of ["drawImage", "getImageData", "putImageData"]) assert.ok(!c.context.calls.some(call => call[0] === name), name);
    }
    renderer.destroy();
});

test("every target is validated once, when the engine starts", async t => {
    const { visible } = browser(t);
    const renderer = await createRenderer(visible, { forceBackend: "webgl2" }), gl = visible.context;
    // RGBA8 for pages, SRGB8_ALPHA8 for clear glass, R8 for coverage, RGBA16F for blurs.
    assert.equal(renderer.stats.framebufferChecks, 4);
    for (let i = 0; i < 40; i++) renderer.draw(...page(i % 5).done(), 1);
    // Another size makes other surfaces, of formats that are known to work.
    Object.assign(visible, { width: 1600, height: 1200 });
    renderer.draw(...page().done(), 2);
    assert.equal(gl.log("checkFramebufferStatus").length, 4);
    assert.ok(renderer.stats.surfaceBytes > 4 * 1600 * 1200);
    const sizes = gl.log("texStorage2D").filter(c => c[2] === "RGBA16F").map(c => c.slice(3));
    assert.ok(sizes.every(([w, h]) => w === 1 || (w % 64 === 0 && h % 64 === 0 && w < 800 && h < 600)), JSON.stringify(sizes));
    renderer.destroy();
});

test("half floats are only for blurs, and either extension will do", async t => {
    for (const [float, format] of [["EXT_color_buffer_half_float", "RGBA16F"], ["EXT_color_buffer_float", "RGBA16F"], [false, "SRGB8_ALPHA8"]]) {
        const { visible } = browser(t, { float });
        const renderer = await createRenderer(visible), gl = visible.context, start = gl.calls.length;
        const made = () => gl.calls.slice(start).filter(c => c[0] === "texStorage2D").map(c => c[3]);
        renderer.draw(...new Frame().clear().glass({ rect: [100, 80, 200, 200], sigma: 0, scale: 1.2 }).done(), 1);
        assert.ok(made().includes("SRGB8_ALPHA8") && !made().includes("RGBA16F"));
        const clear = made().length;
        renderer.draw(...new Frame().clear().glass({ rect: [100, 80, 400, 300], sigma: 8 }).done(), 1);
        // Both directions of the blur.
        assert.deepEqual(made().slice(clear).filter(f => f === format).length, 2);
        renderer.destroy();
    }
});

test("what a pass writes first is not loaded, and what it draws over is", async t => {
    const { visible } = browser(t);
    const renderer = await createRenderer(visible), gl = visible.context;
    const invalidated = () => gl.log("invalidateFramebuffer").length;
    renderer.draw(...new Frame().clear().shape({ rect: [0, 0, 10, 10], fill: solid(1, 1, 1) }).done(), 1);
    assert.equal(invalidated(), 1);
    // A scene that is drawn over the last one keeps it.
    renderer.draw(...new Frame().shape({ rect: [20, 0, 10, 10], fill: solid(1, 1, 1) }).done(), 1);
    assert.equal(invalidated(), 1);
    assert.equal(gl.log("clear").length, 1);
    renderer.destroy();
});

// ---- the lists ----

test("boxes, text and icons share draws until something needs another program", t => {
    const { engine, draw } = compose(t), f = new Frame().clear([0.5, 0, 0, 1]);
    for (let i = 0; i < 20; i++) f.shape({ rect: [10 * i, 0, 8, 8], fill: solid(0, 1, 0) }).text("same", 10 * i, 20);
    draw(f);
    const [pass, ...rest] = engine.frame.passes;
    assert.equal(rest.length, 0);
    assert.deepEqual(pass.clear.map(v => Math.round(v * 255)), [188, 0, 0, 255]);
    assert.equal(pass.draws.length, 1);
    const [{ kind, count, pages }] = pass.draws, items = engine.items(pass.draws[0]);
    assert.deepEqual([kind, count, pages.length], [ITEMS, 40, 1]);
    assert.deepEqual(items.slice(0, 2).map(i => i[4]), [COVER.BOX, COVER.MASK]);
    // One sprite for twenty places.
    assert.equal(engine.stamps.length, 1);
    assert.equal(engine.stamps[0].moves.length, 1);
    assert.equal(new Set(items.filter(i => i[4] === COVER.MASK).map(i => `${i[12]},${i[13]}`)).size, 1);
    draw(new Frame().clear().shape({ rect: [0, 0, 100, 60], radii: [8, 8, 8, 8], fill: glow }).text("over", 5, 5));
    assert.deepEqual(engine.frame.passes[0].draws.map(d => d.kind), [PAINTED, ITEMS]);
    // A shape off the page costs nothing.
    draw(new Frame().clear().shape({ rect: [0, 900, 100, 60], fill: glow }).text("under", 5, 905));
    assert.equal(engine.frame.itemCount, 0);
});

test("glass takes the part of the page that it shows, as late and as seldom as it can", t => {
    const { engine, draw } = compose(t), at = (x, y, more) => ({ rect: [x, y, 100, 100], sigma: 4, ...more });
    const ground = () => new Frame().clear().shape({ rect: [0, 0, 800, 600], fill: solid(0.2, 0.2, 0.2) });
    // Two that are apart look at the same moment. The third shows the first, so it has to wait.
    draw(ground().glass(at(100, 100)).glass(at(500, 100)).glass(at(150, 150)));
    let { passes } = engine.frame;
    assert.deepEqual(passes.map(p => [p.snaps.length, p.draws.filter(d => d.kind === GLASS).length]), [[0, 0], [2, 2], [1, 1]]);
    for (const { snaps } of passes) for (const { source, x, y, width, height, reduction, sigma } of snaps) {
        assert.equal(source, null);
        assert.ok([x, y, width, height].every(v => v % 8 === 0) && width < 200 && height < 200, `${[x, y, width, height]}`);
        assert.deepEqual({ reduction, sigma }, (({ reduction, sigma }) => ({ reduction, sigma }))(blurLevel(4)));
    }
    assert.ok(passes[1].snaps[0].x <= 100 - 12 && passes[1].snaps[0].x + passes[1].snaps[0].width >= 200 + 12);
    // Cards of a group look behind the group, whatever they cover of each other.
    draw(ground().glass(at(100, 100, { behind: 1 })).glass(at(100, 100, { behind: 1 })).glass(at(120, 100, { behind: 1 })));
    ({ passes } = engine.frame);
    assert.deepEqual(passes.map(p => p.snaps.length), [0, 2]);
    assert.equal(passes[1].draws.filter(d => d.kind === GLASS).length, 3);
    // Tint and border go over the glass, before the next one.
    draw(ground().glass(at(100, 100, { tint: [1, 1, 1, 0.2], border: { width: 2, offset: -1, paint: solid(1, 1, 1) } })).glass(at(500, 100)));
    assert.deepEqual(engine.frame.passes[1].draws.map(d => d.kind), [GLASS, ITEMS, GLASS]);
    assert.equal(engine.frame.passes[1].draws[1].count >= 2, true);
});

test("Canvas 2D draws ordinary fills for every fragment and reports a program only once", async t => {
    const { visible } = browser(t), reduced = [];
    const renderer = await createRenderer(visible, { forceBackend: "canvas", onReduced: message => reduced.push(message) });
    t.after(() => renderer.destroy());
    const frame = new Frame().shape({ rect: [5, 5, 120, 120], geometry: 1, fill: solid(0, 1, 0),
        fragment: { id: 8, params: Array(32).fill(0) } });
    for (let i = 0; i < 2; i++) renderer.draw(...frame.done(), 1);
    assert.equal(visible.context.calls.filter(c => c[0] === "fill").length, 2);
    assert.equal(reduced.filter(message => message.includes("fragment #8 (canvas2d)")).length, 1);
});

test("registered fragments reuse programs on parameter changes and report failures once per backend", async t => {
    const { engine, compositor, reduced, draw } = compose(t);
    const compiled = [];
    engine.compileFragment = async (source, lanes) => {
        compiled.push(source);
        if (source === "broken") throw new Error("compiler log");
        return { lanes };
    };
    const entries = [{ id: 1, name: "ok", glsl: "good", wgsl: "better" },
        { id: 2, name: "bad", glsl: "broken", wgsl: "broken" }];
    const shape = (id, phase) => ({ rect: [20, 20, 100, 100], fill: solid(0, 1, 0), fragment: { id, params: Array(32).fill(phase) } });
    const frame = phase => new Frame().clear().shape(shape(1, phase)).shape(shape(2, phase)).shape(shape(3, phase));
    for (const kind of ["webgl2", "webgl2", "webgpu"]) {
        engine.kind = kind;
        compositor.engine = engine;
        await compositor.prepareFragments(entries);
        for (const phase of [0, 1, 2]) {
            draw(frame(phase));
            const [custom, fallback] = engine.frame.passes[0].draws;
            assert.equal(custom.fragment.lanes, 8);
            assert.equal(engine.frame.words[31], phase);
            assert.deepEqual(engine.items(fallback).map(item => item[4]), [COVER.BOX, COVER.BOX]);
        }
    }
    assert.deepEqual(compiled, ["good", "broken", "good", "broken", "better", "broken"]);
    assert.equal(reduced.length, 4);
    assert.match(reduced[0], /bad #2 .*webgl2.*compiler log/);
    assert.match(reduced[1], /#3 .*webgl2.*not registered/);
    assert.match(reduced[2], /bad #2 .*webgpu.*compiler log/);
});

test("fragment batches and glass history distinguish programs with identical parameters", t => {
    const { engine, compositor } = compose(t);
    engine.capabilities = { packedCrops: true };
    const shape = { rect: [20, 20, 100, 100], fill: solid(0, 1, 0) };
    const frame = new Frame().clear().shape(shape).shape(shape).glass({ rect: [20, 20, 100, 100], sigma: 4 });
    const records = Array.from(decodeCommands(...frame.done()));
    const a = { lanes: 1 }, b = { lanes: 1 };
    const draw = (first, second) => {
        records[1].fragment = { program: first, params: [1, 2, 3, 4] };
        records[2].fragment = { program: second, params: [5, 6, 7, 8] };
        compositor.drawRecords(records, null, 800, 600, 1);
        return engine.frame.passes[1].snaps[0].stamp;
    };
    const stamp = draw(a, a);
    assert.equal(draw(a, a), stamp);
    const batch = engine.frame.passes[0].draws[0];
    assert.equal(batch.fragment, a);
    assert.deepEqual(engine.items(batch).map(item => item[28]), [0, 1]);
    assert.deepEqual(Array.from(engine.frame.words.slice(0, 8)), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.notEqual(draw(b, b), stamp);
    draw(a, b);
    const draws = engine.frame.passes[0].draws;
    assert.equal(draws.length, 2);
    assert.equal(draws[0].fragment, a);
    assert.equal(draws[1].fragment, b);
    draw({ lanes: 2 }, null);
    assert.deepEqual(engine.items(engine.frame.passes[0].draws[0]).map(item => item[4]), [COVER.BOX, COVER.BOX]);
});

test("glass tracks sampled sprites even when the atlas reuses the same shelf", t => {
    const { engine, compositor, draw } = compose(t);
    engine.capabilities = { packedCrops: true };
    const pane = { rect: [0, 0, 160, 160], sigma: 4 };
    const mask = i => ({ geometry: 2, rect: [1, 1, 2046, 510], fill: solid(1, 1, 1),
        contours: [{ points: [[-1023, -255], [-800 + i, -255], [-1023, -100]] }] });
    const frame = (first, count) => {
        const f = new Frame().clear().shape(mask(first)).glass(pane);
        for (let i = 1; i <= count; i++) f.shape(mask(i));
        draw(f);
        return engine.frame.passes[1].snaps[0].stamp;
    };
    const stamp = frame(0, 12);
    assert.ok(compositor.stats.evictions > 0);
    assert.equal(frame(0, 12), stamp);
    // The first mask is the oldest in the full atlas. Its replacement occupies
    // identical texels and emits the same item words with different coverage.
    const prev = engine.frame;
    assert.notEqual(frame(20, 0), stamp);
    assert.equal(engine.frame.passes[0].draws[0].pages[0], prev.passes[0].draws[0].pages[0]);
    assert.deepEqual(engine.frame.items.slice(0, 32), prev.items.slice(0, 32));
});

test("only drawn quad uploads invalidate a glass capture", t => {
    const { engine, draw } = compose(t);
    engine.capabilities = { packedCrops: true };
    const render = id => {
        draw(new Frame().clear().batch(id, 1, [Array(16).fill(.5)]).quads(7, 1, [0, 0, 200, 200])
            .glass({ rect: [50, 50, 100, 100], sigma: 4 }));
        return engine.frame.passes[1].snaps[0].stamp;
    };
    render(7);
    const stamp = render(8);
    assert.equal(render(8), stamp);
    assert.notEqual(render(7), stamp);
});

test("blurred Behind glass scrolls within bounded aligned captures on either axis", t => {
    const { engine, draw } = compose(t);
    engine.capabilities = { packedCrops: true };
    const pane = (x, y, red = 0, behind = 1, sigma = 8) => {
        draw(new Frame().clear([red, 0, 0, 1]).glass({ rect: [x, y, 480, 300], sigma, behind }), 2);
        return engine.frame.passes[1].snaps[0];
    };
    const first = pane(120, 100);
    const next = pane(124, 100);
    assert.notEqual(first.stamp, next.stamp);
    assert.ok(next.width > first.width && next.width <= first.width * 1.125);
    assert.equal(next.width % 8, 0);
    assert.equal(pane(128, 100).stamp, next.stamp);
    const changed = pane(128, 100, 1);
    assert.notEqual(changed.stamp, next.stamp);
    assert.equal(changed.width, first.width);
    const up = pane(128, 96, 1);
    assert.ok(up.y < changed.y - 8 && up.y >= 0);
    assert.equal(up.y % 8, 0);
    assert.equal(pane(128, 92, 1).stamp, up.stamp);
    assert.notEqual(pane(128, 92, 1, 1, 9).stamp, up.stamp);
    const exact = pane(120, 100, 0, 0);
    assert.equal(pane(124, 100, 0, 0).width, exact.width);
    const sharp = pane(120, 100, 0, 1, 0);
    assert.equal(pane(124, 100, 0, 1, 0).width, sharp.width);
});

test("layers and foregrounds are surfaces of their own, and end before what shows them", t => {
    const { engine, draw } = compose(t), f = new Frame().clear();
    f.layer({ opacity: 0.5 }).shape({ rect: [0, 0, 50, 50], fill: solid(1, 0, 0) }).glass({ rect: [10, 10, 100, 100], sigma: 2 }).popLayer();
    f.foreground({ rect: [200, 200, 100, 100], sigma: 3 }).shape({ rect: [200, 200, 50, 50], fill: solid(0, 1, 0) }).popForeground();
    draw(f);
    const { passes, words } = engine.frame, [first, second, front, main] = passes;
    assert.equal(passes.length, 4);
    // Glass in a layer looks at the layer.
    assert.equal(first.target, second.target);
    assert.equal(second.snaps[0].source, first.target);
    assert.deepEqual([first.clear, second.clear, front.clear], [[0, 0, 0, 0], null, [0, 0, 0, 0]]);
    assert.equal(main.target, null);
    assert.equal(main.snaps[0].source, front.target);
    assert.deepEqual(main.draws.map(d => d.kind), [PAINTED, GLASS]);
    assert.equal(main.draws[0].picture, first.target);
    const [item] = engine.items(main.draws[0]), at = 4 * item[28];
    assert.equal(item[4], COVER.ALL);
    assert.deepEqual(Array.from(words.subarray(at, at + 3)), [PAINT.PICTURE, 0, 0.5]);
    assert.throws(() => draw(new Frame().clear().layer()), /Unbalanced Mosaic layers/);
    assert.throws(() => draw(new Frame().clear().popLayer()), /Unbalanced Mosaic layers/);
});

test("clips cut whole pixels off the quads, and only soft edges reach the shader", t => {
    const { engine, draw } = compose(t), box = { rect: [0, 0, 400, 400], fill: solid(1, 1, 1) };
    draw(new Frame().clear().clip({ rect: [10, 20, 100, 50] }).shape(box).popClip().shape(box));
    let [inside, outside] = engine.items(engine.frame.passes[0].draws[0]);
    assert.deepEqual([inside.slice(0, 4), inside[7]], [[10, 20, 110, 70], 0]);
    assert.deepEqual(outside.slice(0, 4), [0, 0, 401, 401]);
    draw(new Frame().clear().clip({ rect: [10, 20, 100, 50], radii: [8, 8, 8, 8] }).shape(box).shape({ ...box, rect: [30, 40, 10, 10] })
        .quads(3, 1, [0, 0, 1, 1]).glass({ rect: [0, 0, 60, 60], sigma: 1 }));
    const [boxes, , lens] = [...engine.frame.passes.flatMap(p => p.draws), null];
    let small;
    [inside, small] = engine.items(boxes);
    const { words } = engine.frame, clip = Array.from(words.subarray(4 * inside[6], 4 * inside[6] + 16));
    assert.equal(inside[7], 1);
    assert.deepEqual(clip, [60, 45, 50, 25, 8, 8, 8, 8, 2, 2, 2, 2, 1, 0, 0, 0]);
    // Well within the corners there is nothing to work out.
    assert.equal(small[7], 0);
    assert.equal(lens, null);
    const glass = engine.frame.passes.flatMap(p => p.draws).find(d => d.kind === GLASS);
    assert.deepEqual([glass.area, glass.clipCount], [[10, 20, 61, 61], 1]);
    // A turned clip and one that keeps the outside.
    draw(new Frame().clear().clip({ rect: [10, 20, 100, 50], rotation: 0.5 }).clip({ rect: [40, 40, 10, 10], inverted: 1 }).shape(box));
    [inside] = engine.items(engine.frame.passes[0].draws[0]);
    assert.equal(inside[7], 2);
    assert.equal(engine.frame.words[4 * inside[6] + 16 + 14], 1);
});

test("lit tiles draw from the buffer that they were uploaded to, unless it is stale", t => {
    const { engine, draw } = compose(t), quads = [Array(16).fill(1), Array(16).fill(2)];
    draw(new Frame().clear().batch(9, 4, quads).quads(9, 4, [100, 50, 200, 100]));
    assert.deepEqual([engine.batches[0][0], engine.batches[0][1], engine.batches[0][3]], [9n, 4n, 2]);
    assert.deepEqual(engine.frame.passes[0].draws.map(d => [d.kind, d.area]), [[ITEMS, [100, 50, 300, 150]], [QUADS, [100, 50, 300, 150]]]);
    for (const f of [new Frame().quads(9, 5, [0, 0, 9, 9]), new Frame().quads(8, 4, [0, 0, 9, 9]), new Frame().quads(9, 4, [0, 700, 9, 9])]) {
        draw(f);
        assert.deepEqual(engine.frame.passes[0].draws, []);
    }
    draw(new Frame().clear().quads(9, 4, [0, 0, 9, 9]));
    assert.equal(engine.batches.length, 1);
    assert.equal(engine.frame.passes[0].draws.length, 2);
});

test("what moves is worked out by the shader, and gets the outline of the browser where it stops", t => {
    const { engine, compositor, draw } = compose(t);
    const at = y => new Frame().clear().shape({ rect: [10, y, 200, 100], radii: [9, 12, 9, 12], fill: solid(0.5, 0.5, 0.5) });
    const covers = () => engine.frame.passes[0].draws.flatMap(d => engine.items(d)).map(i => i[4]);
    draw(at(10));
    assert.deepEqual([covers(), compositor.unsettled], [[COVER.MASK], false]);
    for (const y of [10.3, 11.1, 14.7]) {
        draw(at(y));
        assert.deepEqual([covers(), compositor.unsettled], [[COVER.ROUND], true]);
    }
    assert.equal(engine.stamps.length, 1);
    draw(at(14.7));
    assert.deepEqual([covers(), compositor.unsettled], [[COVER.MASK], false]);
    assert.equal(engine.stamps.length, 2);
    // Only the corners of a box are kept, so other sizes and places at the same phase use them too.
    draw(at(14.7));
    draw(new Frame().clear().shape({ rect: [30, 24.7, 500, 300], radii: [9, 12, 9, 12], fill: solid(1, 0, 0) }));
    draw(new Frame().clear().shape({ rect: [30, 24.7, 500, 300], radii: [9, 12, 9, 12], fill: solid(1, 0, 0) }));
    assert.deepEqual(covers(), [COVER.MASK]);
    assert.equal(engine.stamps.length, 2);
});

test("an unfilled inset stroke takes the same box path as a transparent fill", t => {
    const { draw, engine, compositor } = compose(t);
    const rim = { width: 2, offset: -1, paint: solid(1, 0, 0) };
    const f = new Frame().clear();
    for (const geometry of [0, 1]) f.shape({ geometry, rect: [12, 12, 200, 80], strokes: [rim] });
    draw(f);
    const items = engine.items(engine.frame.passes[0].draws[0]);
    assert.deepEqual(items.map(i => [i[4], i[14], i[15], i[27], i[31]]),
        [[COVER.BOX, 0, 2, 0, 1], [COVER.BOX, 1, 2, 0, 1]]);
    assert.equal(compositor.stats.sprites, 0);
});

test("resizing and turning ellipses use shaders, small ones settle and large rings stay analytic", t => {
    const { engine, compositor, draw } = compose(t);
    const orbit = (r, rotation) => ({ geometry: 1, rect: [400 - r, 300 - r / 2, 2 * r, r], rotation,
        strokes: [{ width: 1, paint: solid(1, 1, 1) }] });
    const scene = (zoom, angle) => {
        const f = new Frame().clear();
        for (const r of [73, 89, 108, 138, 161, 184]) f.shape(orbit(r * zoom, angle));
        return f;
    };
    draw(scene(1, -.4), 2);
    const before = compositor.stats.sprites;
    for (const [zoom, angle] of [[1.1, -.4], [1.1, -.3], [1.2, -.2]]) {
        draw(scene(zoom, angle), 2);
        assert.equal(compositor.stats.sprites, before);
        assert.deepEqual(engine.items(engine.frame.passes[0].draws[0]).map(i => i[4]), Array(6).fill(COVER.ELLIPSE));
    }
    const camera = k => {
        const f = new Frame().clear();
        for (let i = 0; i < 8; i++) f.shape(orbit(200 + 55 * i + k, .1 * k));
        for (let i = 0; i < 30; i++) f.shape(orbit(8 + i + k, .1));
        return f;
    };
    draw(camera(1), 2);
    const warm = compositor.stats.sprites;
    for (let k = 2; k <= 6; k++) draw(camera(k), 2);
    assert.equal(compositor.stats.sprites, warm);
    assert.equal(compositor.unsettled, true);
    draw(camera(6), 2);
    const items = engine.frame.passes[0].draws.flatMap(d => engine.items(d));
    assert.ok(items.slice(0, 8).every(i => i[4] === COVER.ELLIPSE));
    assert.ok(items.slice(8).every(i => i[4] === COVER.MASK));
    assert.equal(compositor.unsettled, false);
});

test("paths that touch are one sprite in color", t => {
    const { engine, compositor, draw } = compose(t), triangle = (x, color) => ({ rect: [x, 10, 40, 40], geometry: 2, fill: color,
        contours: [{ points: [[-20, 20], [0, -20], [20, 20]] }] });
    const icon = x => new Frame().clear().shape(triangle(x, solid(1, 0, 0))).shape(triangle(x + 20, solid(0, 1, 0))).shape(triangle(x + 200, solid(0, 0, 1)));
    draw(icon(10));
    const items = engine.items(engine.frame.passes[0].draws[0]);
    assert.deepEqual(items.map(i => i[4]), [COVER.COLOR, COVER.MASK]);
    assert.equal(engine.pages.length, 2);
    for (let i = 0; i < 3; i++) draw(icon(10));
    assert.equal(engine.stamps.length, 1);
    draw(icon(30));
    draw(icon(30));
    assert.equal(compositor.unsettled, false);
    assert.equal(engine.stamps.length, 1);
});

test("a filled and stroked contour traces once and keeps its points in the sprite key", t => {
    const { engine, draw } = compose(t), paths = [];
    engine.stamp = canvas => paths.push(canvas.getContext("2d").calls.splice(0)
        .map(([name]) => name).filter(name => ["moveTo", "lineTo", "fill", "stroke"].includes(name)));
    const icon = tip => new Frame().clear().shape({
        rect: [10, 10, 40, 40], geometry: 2, fill: solid(1, 0, 0),
        contours: [{ points: [[-20, 20], [tip, -20], [20, 20]] }],
        strokes: [{ width: 1, paint: solid(0, 0, 0) }],
    });
    for (const tip of [0, 0, 3, 0]) draw(icon(tip));
    const path = ["moveTo", "lineTo", "lineTo", "fill", "stroke"];
    assert.deepEqual(paths, [path, path]);
});

test("a gradient that moves within its shape needs no sprites, and one again where it stops", t => {
    const { engine, compositor, draw } = compose(t), swatch = x => new Frame().clear().shape({
        rect: [10, 10, 26, 26], radii: [13, 13, 13, 13], strokes: [{ width: 1, offset: -0.5, paint: solid(1, 1, 1, 0.4) }],
        fill: { kind: 4, coords: [x, 20, 19, 19], space: 0, extend: 0, stops: STOPS } });
    const kinds = () => engine.frame.passes[0].draws.map(d => d.kind), sprites = () => compositor.stats.sprites;
    draw(swatch(20));
    draw(swatch(20));
    assert.deepEqual([kinds(), sprites()], [[ITEMS], 1]);
    draw(swatch(20.5));
    // The fill and the stroke by themselves.
    assert.deepEqual([kinds(), sprites(), compositor.unsettled], [[PAINTED, ITEMS], 3, true]);
    for (let i = 0; i < 20; i++) draw(swatch(21 + i / 3));
    assert.deepEqual([kinds(), sprites()], [[PAINTED, ITEMS], 3]);
    let frames = 0;
    do draw(swatch(21 + 19 / 3)); while (compositor.unsettled && ++frames < 5);
    assert.ok(frames < 5);
    assert.deepEqual([kinds(), sprites()], [[ITEMS], 4]);
});

// ---- the atlas ----

test("large paths share one phase in motion and settle exactly, small masks keep subpixel motion", t => {
    const { draw, compositor } = compose(t);
    const path = (x, w) => new Frame().clear().shape({ geometry: 2, rect: [x, 20, w, w],
        contours: [{ points: [[0, 0], [1, 0], [0, 1]] }], fill: solid(1, 1, 1) });
    for (const x of [1, 1.25, 1.5, 1.75, 2.125]) draw(path(x, 300));
    assert.equal(compositor.stats.sprites, 1);
    assert.ok(compositor.unsettled);
    draw(path(2.125, 300));
    assert.equal(compositor.stats.sprites, 2);
    assert.ok(!compositor.unsettled);
    draw(path(2.125, 300));
    assert.equal(compositor.stats.sprites, 2);
    for (const x of [1, 1.25, 1.5, 1.75]) draw(path(x, 40));
    assert.equal(compositor.stats.sprites, 6);
});

test("a HiDPI strip keeps its visible trace masks on scroll and releases spare pages on resize", t => {
    const { compositor, draw } = compose(t);
    const strip = scroll => {
        const f = new Frame().clear();
        for (let i = 0; i < 20; i++) {
            const rect = [20 + i * 253 - scroll, 300, 200, 650];
            const points = [[-100, -325], [i, 0], [-100, 325]];
            f.shape({ geometry: 2, rect, contours: [{ points }], fill: solid(.2, .4, .8) });
            f.shape({ geometry: 2, rect, contours: [{ points, closed: 0 }], strokes: [{ width: 1.8, paint: solid(1, 1, 1) }] });
        }
        compositor.draw(...f.done(), 5120, 2880, 2);
        assert.ok(compositor.stats.atlasBytes <= 24 << 20);
    };
    for (let i = 0; i < 120; i++) strip(i * 21.37);
    assert.ok(compositor.stats.atlasBytes > ATLAS_BYTES);
    assert.ok(compositor.stats.uploadedPixels < 80e6);
    draw(new Frame().clear());
    assert.ok(compositor.stats.atlasBytes <= ATLAS_BYTES);
});

test("the atlas keeps to its bytes, and lets go of what was not seen for longest", t => {
    browser(t);
    const engine = recorder(), stats = { sprites: 0, evictions: 0, uploads: 0, uploadedPixels: 0, atlasBytes: 0 };
    const [width, height] = pageSize(false), atlas = new Atlas(engine, stats, 2 * width * height);
    const make = name => atlas.find(name) ?? atlas.make(name, width, 256, false, () => {});
    const perPage = height / 256, frame = (...names) => {
        atlas.begin();
        const made = names.map(make);
        atlas.flush();
        atlas.end();
        assert.ok(atlas.bytes <= 2 * width * height);
        return made;
    };
    for (let i = 0; i < 2 * perPage; i++) frame(`s${i}`);
    assert.deepEqual([atlas.size, stats.evictions, engine.pages.length], [2 * perPage, 0, 2]);
    const [kept] = frame("s0"), uploads = stats.uploads;
    assert.equal(stats.uploads, uploads);
    frame("new");
    // s1 is older than s0, which was just used.
    assert.deepEqual([stats.evictions, kept.live, atlas.size], [1, true, 2 * perPage]);
    atlas.begin();
    assert.equal(atlas.find("s1"), undefined);
    assert.ok(atlas.find("s0") && atlas.find("s2"));
    atlas.end();
    // A frame may need more than fits. It is drawn whole, and the bytes go right after it.
    const many = Array.from({ length: 3 * perPage }, (_, i) => `m${i}`);
    atlas.begin();
    const all = many.map(make);
    assert.ok(all.every(s => s.live) && atlas.bytes > 2 * width * height);
    const places = all.map(({ pieces: [p] }) => `${p.page.id}:${p.y}`);
    assert.equal(new Set(places).size, many.length);
    atlas.end();
    assert.ok(atlas.bytes <= 2 * width * height && engine.dropped.length > 0);
    assert.equal(all.filter(s => s.live).length, 2 * perPage);
    assert.ok(ATLAS_BYTES <= 16 << 20);
    atlas.clear();
    assert.deepEqual([atlas.size, atlas.bytes], [0, 0]);
});

test("what was just shown stays, and idle pages go to whoever needs one", t => {
    browser(t);
    const engine = recorder(), stats = { sprites: 0, evictions: 0, uploads: 0, uploadedPixels: 0, atlasBytes: 0 };
    const [width, height] = pageSize(false), [across, down] = pageSize(true), atlas = new Atlas(engine, stats, 3 * width * height);
    const frame = (...wanted) => {
        atlas.begin();
        for (const [name, w, h, color] of wanted) atlas.find(name) ?? atlas.make(name, w, h, color, () => {});
        atlas.flush();
        atlas.end();
    };
    // Pictures fill two of three pages once, and nobody looks at them again.
    frame(["c0", across, down, true]);
    frame(["c1", across, down, true]);
    assert.deepEqual(engine.pages.map(p => p.width), [across, across]);
    // These masks take more than a page. Frame after frame they must not push each other out.
    const masks = Array.from({ length: 6 }, (_, i) => [`m${i}`, width, height / 4, false]);
    frame(...masks.slice(0, 4));
    for (let i = 0; i < 10; i++) frame(...masks);
    assert.equal(stats.sprites, 2 + 6);
    assert.deepEqual([engine.pages.length, engine.dropped, stats.evictions], [4, [0], 1]);
    assert.ok(atlas.bytes <= 3 * width * height);
    // Masks that nobody wants give way before those that are on the page.
    for (let i = 0; i < 40; i++) frame(...masks.slice(0, 3), [`n${i}`, width, height / 4, false]);
    assert.equal(stats.sprites, 2 + 6 + 40);
});

test("sprites never overlap, and larger ones than the scratch canvas come in pieces", t => {
    browser(t);
    const engine = recorder(), stats = { sprites: 0, evictions: 0, uploads: 0, uploadedPixels: 0, atlasBytes: 0 }, atlas = new Atlas(engine, stats);
    atlas.begin();
    const made = [];
    for (let i = 0; i < 300; i++) made.push(atlas.make(`s${i}`, 5 + i * 37 % 90, 7 + i * 53 % 60, i % 5 === 0, () => {}));
    const [across] = pageSize(false), large = atlas.make("large", across + 10, SCRATCH_HEIGHT + 20, false, () => {});
    atlas.flush();
    assert.equal(large.pieces.length, 4);
    assert.deepEqual(large.pieces.map(p => [p.dx, p.dy, p.width, p.height]),
        [[0, 0, across, SCRATCH_HEIGHT], [across, 0, 10, SCRATCH_HEIGHT], [0, SCRATCH_HEIGHT, across, 20], [across, SCRATCH_HEIGHT, 10, 20]]);
    const pieces = [...made, large].flatMap(s => s.pieces);
    for (const p of pieces) {
        assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.width <= p.page.width && p.y + p.height <= p.page.height);
        for (const o of pieces) assert.ok(o === p || o.page !== p.page || o.x >= p.x + p.width || p.x >= o.x + o.width ||
            o.y >= p.y + p.height || p.y >= o.y + o.height);
    }
    for (const { width, height, moves } of engine.stamps) {
        assert.ok(width <= SCRATCH_WIDTH && height <= SCRATCH_HEIGHT);
        for (const { from: [x, y], width: w, height: h } of moves) assert.ok(x + w <= width && y + h <= height);
    }
    assert.equal(engine.stamps.reduce((sum, s) => sum + s.moves.length, 0), pieces.length);
});

test("WebGPU fits the scratch canvas to each packed batch without changing raster positions", t => {
    browser(t);
    const engine = recorder(), canvases = [], positions = [];
    engine.kind = "webgpu";
    engine.stamp = (source, width, height, moves) => {
        assert.ok(source.width >= width && source.height >= height);
        assert.deepEqual(moves.map(m => m.from), positions.splice(0));
        canvases.push(source);
    };
    const atlas = new Atlas(engine, { sprites: 0, uploads: 0, uploadedPixels: 0 });
    atlas.begin();
    const make = (key, w, h) => atlas.make(key, w, h, false, (_, x, y) => positions.push([x, y]));
    make("first", 80, 40);
    atlas.flush();
    make("second", 400, 40);
    make("third", 500, 60);
    assert.deepEqual(positions, []);
    atlas.flush();
    make("tall", 100, SCRATCH_HEIGHT);
    atlas.flush();
    make("last", 80, 40);
    atlas.flush();
    assert.equal(canvases.length, 4);
    assert.ok(canvases[0].width < canvases[1].width && canvases[0].height < SCRATCH_HEIGHT);
    assert.equal(canvases[3], canvases[0]);
    atlas.end();
});

test("sprites depend on the font, the scale and the fraction of a pixel, and go when fonts arrive", t => {
    const { engine, compositor, draw } = compose(t), stamped = () => engine.stamps.reduce((sum, s) => sum + s.moves.length, 0);
    const say = (x, more) => new Frame().clear().text("word", x, 10, more);
    draw(say(10));
    // Text sits on whole pixels wherever it is.
    for (const x of [11, 40.4, 300]) draw(say(x));
    assert.equal(stamped(), 1);
    draw(say(10, { size: 17 }));
    draw(say(10, { color: [1, 0, 0, 1] }));
    assert.equal(stamped(), 3);
    draw(say(10), 2);
    assert.equal(stamped(), 4);
    draw(say(10), 2);
    assert.equal(stamped(), 4);
    compositor.refresh();
    assert.equal(engine.dropped.length, engine.pages.length);
    draw(say(10), 2);
    assert.equal(stamped(), 5);
});

test("surfaces are used again, and go when nobody wants them", () => {
    const freed = [];
    let made = 0;
    const pool = new SurfacePool((format, width, height) => ({ format, width, height, id: made++ }), s => freed.push(s.id));
    for (let i = 0; i < 100; i++) {
        // Glass that moves needs a few pixels more or less.
        const a = pool.borrow("half", 100 + i % 20, 60), b = pool.borrow("half", 100, 60), c = pool.borrow("full", 800, 601, true);
        assert.ok(a !== b && a.width === 128 && a.height === 64);
        assert.deepEqual([c.width, c.height], [800, 601]);
        for (const s of [a, b, c]) pool.give(s);
        pool.give(null);
        pool.tidy();
    }
    assert.equal(made, 3);
    for (let i = 0; i <= PATIENCE + 1; i++) {
        pool.give(pool.borrow("full", 800, 601, true));
        pool.tidy();
    }
    assert.deepEqual(freed.sort(), [0, 1]);
});

// ---- paints ----

/** Works the words of `packPaint` out like the shaders do. */
function evaluate(words, count, x, y) {
    const at = i => words.subarray(4 * i, 4 * i + 4), fract = v => v - Math.floor(v), lerp = (a, b, t) => a + (b - a) * t;
    const fromOklab = ([l, a, b]) => {
        const [p, q, r] = [l + .39633778 * a + .21580376 * b, l - .105561346 * a - .06385417 * b, l - .08948418 * a - 1.2914855 * b].map(v => v ** 3);
        return [4.0767417 * p - 3.3077116 * q + .23096994 * r, -1.268438 * p + 2.6097574 * q - .34131938 * r, -.0041960863 * p - .7034186 * q + 1.7076147 * r];
    };
    const fromSpace = (c, space) => space === 2 ? c : space === 3 ? c.map(decode) :
        fromOklab(space === 1 ? [c[0], c[1] * Math.cos(c[2]), c[1] * Math.sin(c[2])] : c);
    const extended = (t, mode) => mode === 1 ? fract(t) : mode === 2 ? 1 - Math.abs(1 - fract(t / 2) * 2) : Math.min(1, Math.max(0, t));
    function ramp(stops, n, space, t) {
        if (!n) return [0, 0, 0, 0];
        let next = 0;
        while (next < n && (next === 0 ? t > at(stops + 1)[0] : t >= at(stops + 2 * next + 1)[0])) next++;
        const i = stops + 2 * Math.max(next - 1, 0), j = stops + 2 * Math.min(next, n - 1), p = at(i), q = at(j);
        const from = at(i + 1)[0], span = at(j + 1)[0] - from, f = span > 1e-6 ? (t - from) / span : 0, alpha = lerp(p[3], q[3], f);
        const wp = alpha > 1e-7 ? (1 - f) * p[3] / alpha : 1 - f, wq = alpha > 1e-7 ? f * q[3] / alpha : f, color = [0, 1, 2].map(k => p[k] * wp + q[k] * wq);
        if (space === 1) {
            const start = p[1] < 1e-4 && q[1] >= 1e-4 ? q[2] : p[2], end = q[1] < 1e-4 && p[1] >= 1e-4 ? p[2] : q[2];
            let arc = end - start;
            if (arc > Math.PI) arc -= 2 * Math.PI;
            if (arc < -Math.PI) arc += 2 * Math.PI;
            color[2] = start + arc * f;
        }
        return [...fromSpace(color, space).map(v => v * alpha), alpha];
    }
    const spline = (p, q, r, s, t) => .5 * (2 * q + (r - p) * t + (2 * p - 5 * q + 4 * r - s) * t * t + (3 * q - p - 3 * r + s) * t * t * t);
    function mesh(colors, cols, rows, space, u, v) {
        const clamp = (value, max) => Math.min(max, Math.max(0, value)), gx = clamp(u, 1) * (cols - 1), gy = clamp(v, 1) * (rows - 1);
        const cx = Math.floor(gx), cy = Math.floor(gy), color = (i, j) => at(colors + clamp(j, rows - 1) * cols + clamp(i, cols - 1));
        const c = [0, 1, 2, 3].map(k => spline(...[-1, 0, 1, 2].map(j =>
            spline(...[-1, 0, 1, 2].map(i => color(cx + i, cy + j)[k]), gx - cx)), gy - cy)), alpha = clamp(c[3], 1);
        return [...fromSpace(c.slice(0, 3).map(v => alpha > 1e-7 ? v / alpha : v), space).map(v => v * alpha), alpha];
    }
    let all = [0, 0, 0, 0], i = 0;
    const held = [];
    for (; count > 0; count--) {
        const [code, mode, opacity, n] = at(i), place = at(i + 1), [space, extend, cols, rows] = at(i + 2), stops = i + 3;
        i += 3 + n * (code === PAINT.MESH ? 1 : 2);
        let one;
        if (code === PAINT.PUSH) {
            held.push(all);
            all = [0, 0, 0, 0];
            continue;
        }
        if (code === PAINT.POP) {
            one = all;
            all = held.pop();
        } else if (code === PAINT.SOLID) one = Array.from(place);
        else {
            const dx = x - place[0], dy = y - place[1];
            if (code === PAINT.MESH) one = mesh(stops, cols, rows, space, dx * place[2], dy * place[3]);
            else one = ramp(stops, n, space, extended(code === PAINT.LINE ? dx * place[2] + dy * place[3] :
                code === PAINT.RADIAL ? Math.hypot(dx * place[2], dy * place[3]) :
                code === PAINT.DIAMOND ? Math.abs(dx) * place[2] + Math.abs(dy) * place[3] : fract((Math.atan2(dy, dx) - place[2]) / (2 * Math.PI)), extend));
        }
        one = one.map(v => v * opacity);
        all = mode === 256 ? [0, 1, 2].map(k => all[k] + one[k]).concat(all[3]) :
            mode === 512 ? [0, 1, 2].map(k => all[k] * (1 - one[3] + one[k])).concat(all[3]) : all.map((v, k) => one[k] + v * (1 - one[3]));
    }
    return all;
}

test("the words of a paint give the colors that the canvas samples", () => {
    const rect = [20, 10, 200, 120], ramps = [
        { kind: 2, coords: [50, 20, 150, 90] }, { kind: 3, coords: [0.7, 0, 0, 0] }, { kind: 4, coords: [100, 60, 80, 80] },
        { kind: 4, coords: [100, 60, 90, 30] }, { kind: 5, coords: [100, 60, 0.6, 0] }, { kind: 6, coords: [100, 60, 60, 40] },
    ];
    const colors = [[1, 0, 0, 1], [0, 1, 0, 0.5], [0, 0, 1, 1], [1, 1, 1, 0.2], [0, 0, 0, 1], [1, 0.5, 0, 0]], paints = [solid(0.4, 0.2, 0.7, 0.5), glow];
    for (const space of [0, 1, 2, 3]) {
        for (const ramp of ramps) for (const extend of [0, 1, 2]) paints.push({ ...ramp, space, extend, stops: STOPS });
        paints.push({ kind: 7, coords: rect, cols: 3, rows: 2, space, colors });
        // Gray has no hue, and stops may start late and share a place.
        paints.push({ ...ramps[0], space, extend: 0, stops: [{ at: 0.2, color: [0.5, 0.5, 0.5, 1] }, { at: 0.5, color: [1, 0, 0.2, 1] }, { at: 0.5, color: [0, 0, 1, 1] }] });
    }
    paints.push({ kind: 8, layers: [{ blend: 0, opacity: 0.5, paint: paints[3] }, { blend: 512, opacity: 1, paint: { kind: 8, layers: [
        { blend: 0, opacity: 1, paint: paints[5] }, { blend: 256, opacity: 0.4, paint: { kind: 8, layers: [{ blend: 0, opacity: 0.8, paint: paints[8] }] } }] } }] });
    let array = new Float32Array(4), worst = 0;
    for (const paint of paints) {
        const { ops } = packPaint(paint, rect, floats => {
            array = new Float32Array(floats);
            return { out: array, at: 0 };
        });
        for (let k = 0; k < 60; k++) {
            const x = 5 + k * 71.3 % 240, y = 3 + k * 37.7 % 140, want = samplePaint(paint, x, y, rect), got = evaluate(array, ops.length, x, y);
            for (let c = 0; c < 4; c++) {
                worst = Math.max(worst, Math.abs(got[c] - want[c]));
                assert.ok(Math.abs(got[c] - want[c]) < 1e-3, `${JSON.stringify(paint)} at ${x}, ${y}: ${got} for ${want}`);
            }
        }
    }
    // Far below half a level of eight bits.
    assert.ok(worst < 1e-3 && worst > 0);
});

test("paints that look alike everywhere are colors, and only some can glow", () => {
    assert.deepEqual(solidOf(solid(1, 0, 0.5, 1)), [1, 0, 188 / 255, 1]);
    const half = solidOf(solid(1, 0, 0.5, 0.5));
    assert.deepEqual(half.map(v => Math.round(v * 255 * 2) / 2), [127.5, 0, 94, 127.5]);
    // Light ends at white, so an edge that is half there shows half of white.
    assert.deepEqual(solidOf(solid(3, 0.2, 0, 1)).map(v => Math.round(v * 255)), [255, 124, 0, 255]);
    assert.equal(solidOf({ kind: 2, coords: [0, 0, 1, 1], space: 0, extend: 0, stops: STOPS }), null);
    const ramp = { coords: [0, 0, 9, 9], space: 0, extend: 0, stops: STOPS };
    assert.deepEqual([2, 3, 4, 5, 6].map(kind => isNative({ ...ramp, kind })), [true, true, true, true, false]);
    assert.equal(isNative({ ...ramp, kind: 4, coords: [0, 0, 9, 5] }), false);
    assert.equal(isNative(glow), false);
});

test("a scroll changes the places of a paint, and nothing of it is made again", t => {
    const { engine, draw } = compose(t);
    draw(page(0));
    const painted = () => engine.frame.passes.flatMap(p => p.draws).filter(d => d.kind === PAINTED).flatMap(d => engine.items(d));
    const read = i => { const at = 4 * painted()[i][28]; return Array.from(engine.frame.words.subarray(at, at + 12)); }, first = read(0);
    for (const scroll of [1, 5, 30]) {
        draw(page(scroll));
        assert.deepEqual(read(0), first.map((v, i) => i === 5 ? v - scroll : v));
    }
});

test("masks for a canvas match the paint at every pixel", () => {
    const mask = (paint, more) => ({ rect: [2, 1, 30, 20], key: 0n, uv: [0, 0, 1, 1], opacity: 0.9, inverted: 0, luminance: 0, composite: 0, paint, ...more });
    for (const paint of [glow, { kind: 2, coords: [2, 1, 30, 18], space: 1, extend: 0, stops: STOPS }, solid(1, 1, 1, 0.4)])
        for (const more of [{}, { inverted: 1 }, { luminance: 1 }]) {
            const one = mask(paint, more), alpha = maskAlpha([one], () => null, 0, 0, 40, 24, 1);
            for (let y = 0; y < 24; y++) for (let x = 0; x < 40; x++) {
                const inside = x >= 2 && x < 32 && y >= 1 && y < 21, got = alpha[y * 40 + x];
                const want = inside ? 255 * maskCoverage(one, samplePaint(paint, x + 0.5, y + 0.5, one.rect)) : 0;
                assert.ok(Math.abs(got - want) <= 1.5, `${got} for ${want} at ${x}, ${y}`);
            }
        }
});

// ---- streams ----

test("decoded frames are the same with and without the last one to compare with", () => {
    const decoder = new FrameDecoder(), plain = ([words, pool]) => [...decodeCommands(words, pool)];
    const check = frame => {
        const data = frame.done(), records = decoder.read(data[0], data[1]);
        assert.deepEqual(records, plain(data));
        return [...records];
    };
    const first = check(page(0));
    assert.equal(decoder.decoded, first.length);
    const uploads = first.filter(s => s.op === 15).length;
    const second = check(page(0));
    // Only what holds a view of the module's memory is read again.
    assert.equal(decoder.decoded, uploads);
    second.forEach((s, i) => assert.equal(s === first[i], s.op !== 15));
    const third = check(page(12.5));
    // The tiles are the only other record that is read again when it moves.
    assert.equal(decoder.decoded, uploads + 1);
    assert.equal(third[2], first[2]);
    assert.equal(third[2].rect[1], 27.5);
    assert.equal(third.find(s => s.op === 3).y, 47.5);
    // Another word in the pool, other colors, records more and less.
    const changed = page(12.5);
    changed.pool[0] ^= 1;
    assert.equal(check(changed).find(s => s.op === 3) === third.find(s => s.op === 3), false);
    check(page(3).text("more", 1, 2));
    check(new Frame().clear());
    check(page(3));
    assert.throws(() => decoder.read(new Float32Array([2, 9, 0, 1]), new Uint8Array()), RangeError);
    check(page(3));
});

// ---- the GPU goes ----

test("WebGL warms a fresh fragment program before restoring the first frame", async t => {
    const { visible } = browser(t);
    const entry = { id: 4, glsl: "vec4 mosaic_fill(vec2 uv, vec2 sizePx, float dpr, vec4 p[8]) { return p[0]; }" };
    await assert.rejects(createRenderer(visible, { fragments: [entry, entry] }), /duplicate Mosaic fragment/);
    let done;
    const restored = new Promise(resolve => { done = resolve; });
    const renderer = await createRenderer(visible, { fragments: [entry], onRestore: done });
    t.after(() => renderer.destroy());
    const gl = visible.context, frame = new Frame().clear().shape({
        rect: [0, 0, 32, 32], fill: solid(1, 0, 0), fragment: { id: 4, params: Array(32).fill(1) },
    }).shape({ rect: [50, 0, 32, 32], geometry: 1, fill: { kind: 4, coords: [66, 16, 16, 16], stops: STOPS },
        fragment: { id: 5, params: Array(32).fill(0) } });
    const programs = () => gl.programs.filter(p => p.shaders.some(s => s.source.includes(entry.glsl)));
    assert.equal(programs().length, 1);
    renderer.draw(...frame.done(), 1);
    const uploads = renderer.stats.uploads;
    assert.ok(uploads > 0);
    gl.lose();
    gl.restore();
    await restored;
    assert.equal(programs().length, 2);
    const at = gl.calls.length;
    renderer.draw(...frame.done(), 1);
    assert.ok(renderer.stats.uploads > uploads, "the fallback mask belongs to the new context");
    const used = gl.calls.slice(at).filter(c => c[0] === "useProgram").map(c => c[1]);
    assert.ok(used.includes(programs()[1]));
    assert.ok(!used.includes(programs()[0]));
});

test("a WebGL context that comes back gets everything again, and frames in between are harmless", async t => {
    const { visible } = browser(t);
    let restored = 0;
    const renderer = await createRenderer(visible, { onRestore: () => { restored++; } }), gl = visible.context;
    const f = new Frame().clear().upload(1, 1, 1, [200, 100, 50, 128]).image(1, [0, 0, 20, 20]).text("kept", 5, 5);
    renderer.draw(...f.done(), 1);
    gl.lose();
    const before = gl.calls.length;
    // Uploads only come once, so this one has to be kept for later.
    assert.deepEqual(renderer.draw(...new Frame().clear().upload(2, 1, 1, [1, 2, 3, 255]).text("still", 5, 5).done(), 1), ["still"]);
    assert.ok(gl.calls.slice(before).every(([name]) => name === "isContextLost"));
    assert.equal(restored, 0);
    gl.restore();
    assert.equal(restored, 1);
    const again = gl.calls.length;
    renderer.draw(...new Frame().clear().image(1, [0, 0, 20, 20]).image(2, [20, 0, 20, 20]).text("kept", 5, 5).done(), 1);
    const pictures = gl.calls.slice(again).filter(c => c[0] === "texSubImage2D" && c[9] instanceof Uint8Array).map(c => [...c[9]]);
    assert.deepEqual(pictures, [[100, 50, 25, 128], [1, 2, 3, 255]]);
    assert.equal(renderer.canvas, visible);
    assert.equal(visible.replacement, undefined);
    renderer.destroy();
});

test("a WebGL context that stays away is replaced, with another canvas if need be", async t => {
    for (const webgl of [true, false]) {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const page = { webgl }, { visible, document, canvases } = browser(t), moved = [];
        document.activeElement = visible;
        let done;
        const restored = new Promise(ok => { done = ok; });
        const renderer = await createRenderer(visible, { onRestore: () => done(), onCanvas: c => moved.push(c), onReduced: () => {} });
        if (!page.webgl) {
            // From here on this browser has no WebGL to give.
            const { createElement } = document;
            document.createElement = () => {
                const canvas = createElement(), { getContext } = canvas;
                canvas.getContext = (kind, ...rest) => kind === "webgl2" ? null : getContext(kind, ...rest);
                return canvas;
            };
            visible.cloneNode = () => Object.assign(document.createElement(), { width: 800, height: 600 });
        }
        visible.context.lose();
        t.mock.timers.tick(3000);
        await restored;
        assert.equal(renderer.kind, webgl ? "webgl2" : "canvas2d");
        assert.deepEqual(moved, webgl && renderer.canvas === visible ? [] : [renderer.canvas]);
        assert.notEqual(renderer.canvas.context, null);
        assert.deepEqual([renderer.canvas.width, renderer.canvas.height], [800, 600]);
        if (moved.length) {
            assert.equal(document.activeElement, renderer.canvas);
            assert.equal(visible.replacement, renderer.canvas);
        }
        renderer.draw(...new Frame().clear().text("again", 5, 5).done(), 1);
        renderer.destroy();
        t.mock.timers.reset();
        assert.ok(canvases.length > 1);
    }
});

/** A `navigator.gpu` that counts what a frame asks of it. */
function fakeGpu() {
    const devices = [];
    const gpu = {
        devices, getPreferredCanvasFormat: () => "bgra8unorm",
        context: canvas => ({ configured: [], configure(made) { this.configured.push(made); },
            getCurrentTexture: () => ({ createView: () => ({ screen: canvas }) }) }),
        requestAdapter: async () => ({ requestDevice: async () => {
            const calls = [], log = (op, more) => { calls.push({ op, ...more }); };
            let lose;
            const device = {
                calls, lost: new Promise(ok => { lose = ok; }), fail: () => lose({ reason: "unknown" }), destroy: () => lose({ reason: "destroyed" }),
                createBuffer: made => { log("createBuffer"); return { ...made, destroy() {} }; },
                createTexture: made => { log("createTexture", made); return { ...made, createView: () => ({ made }), destroy() {} }; },
                createShaderModule: made => made, createRenderPipeline: made => ({ ...made, getBindGroupLayout: () => ({}) }),
                createBindGroupLayout: made => made, createPipelineLayout: made => made, createSampler: () => ({}),
                createBindGroup: made => { log("createBindGroup"); return made; },
                pushErrorScope() {}, popErrorScope: async () => null,
                createCommandEncoder() {
                    log("encoder");
                    return {
                        beginRenderPass({ colorAttachments: [to] }) {
                            const pass = { load: to.loadOp, screen: Boolean(to.view.screen), draws: 0, scissors: [] };
                            log("pass", { pass });
                            return { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, end() {},
                                setScissorRect(...rect) { pass.scissors.push(rect); }, draw() { pass.draws++; } };
                        },
                        finish() {},
                    };
                },
                queue: {
                    writeBuffer: () => log("writeBuffer"), writeTexture: () => log("writeTexture"), submit: () => log("submit"),
                    copyExternalImageToTexture: ({ source }, _, size) => log("copy", { source, size }),
                },
            };
            devices.push(device);
            return device;
        } }),
    };
    return gpu;
}
const WEBGPU = {
    GPUBufferUsage: { COPY_DST: 1, UNIFORM: 2, STORAGE: 4, VERTEX: 8 }, GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
};

test("WebGPU imports premultiplied color directly and stages mixed sprites with one canvas copy", async t => {
    const gpu = fakeGpu(), { visible, document } = browser(t, { gpu });
    setGlobals(t, WEBGPU);
    const driver = await openWebGpu(document.createElement("canvas")), engine = driver.resident(visible);
    const [device] = gpu.devices, mask = engine.createPage(false), color = engine.createPage(true);
    const source = document.createElement("canvas"), copies = [];
    source.getContext("2d").getImageData = () => assert.fail("unexpected atlas readback");
    device.queue.copyExternalImageToTexture = (src, dst, size) => {
        assert.equal(src.source, source);
        assert.equal(dst.premultipliedAlpha, true);
        for (const flag of Object.values(GPUTextureUsage)) assert.ok(dst.texture.usage & flag);
        copies.push([src.origin, dst.texture, dst.origin, size]);
    };
    const icon = { from: [2, 1], page: color, x: 7, y: 8, width: 3, height: 2 };
    engine.stamp(source, 5, 3, [icon]);
    assert.deepEqual(copies, [[[2, 1], color.texture, [7, 8], [3, 2]]]);
    assert.ok(!device.calls.some(c => c.op === "submit"));
    engine.stamp(source, 5, 3, [icon, { from: [0, 0], page: mask, x: 3, y: 4, width: 2, height: 3 }]);
    assert.equal(copies.length, 2);
    const sheet = copies[1][1];
    assert.notEqual(sheet, color.texture);
    assert.equal(sheet.format, "rgba8unorm");
    assert.deepEqual(copies[1], [[0, 0], sheet, undefined, [5, 3]]);
    assert.equal(device.calls.filter(c => c.op === "pass").length, 2);
    assert.ok(!device.calls.some(c => c.op === "writeTexture"));
    engine.dispose();
});

test("WebGPU falls back to one read per batch without external image support", async t => {
    const gpu = fakeGpu(), { visible, document } = browser(t, { gpu });
    setGlobals(t, WEBGPU);
    const driver = await openWebGpu(document.createElement("canvas")), engine = driver.resident(visible);
    const [device] = gpu.devices, mask = engine.createPage(false), color = engine.createPage(true);
    const source = document.createElement("canvas"), ctx = source.getContext("2d");
    delete device.queue.copyExternalImageToTexture;
    let reads = 0;
    ctx.getImageData = (x, y, w, h) => {
        reads++;
        assert.deepEqual([x, y, w, h], [0, 0, 3, 2]);
        return { data: Uint8ClampedArray.of(
            0, 0, 0, 17, 0, 0, 0, 23, 255, 128, 0, 128,
            0, 0, 0, 37, 0, 0, 0, 42, 127, 255, 255, 0,
        ) };
    };
    const writes = [];
    device.queue.writeTexture = ({ texture, origin }, bytes, { bytesPerRow }, size) => {
        assert.ok(texture.usage & GPUTextureUsage.COPY_DST);
        writes.push([texture.format, origin, bytesPerRow, size, [...bytes.slice(0, bytesPerRow * size[1])]]);
    };
    engine.stamp(source, 3, 2, [
        { from: [0, 0], page: mask, x: 7, y: 8, width: 2, height: 2 },
        { from: [2, 0], page: color, x: 2, y: 5, width: 1, height: 2 },
    ]);
    assert.equal(reads, 1);
    assert.deepEqual(writes, [
        ["r8unorm", [7, 8], 2, [2, 2], [17, 23, 37, 42]],
        ["rgba8unorm", [2, 5], 4, [1, 2], [128, 64, 0, 128, 0, 0, 0, 0]],
    ]);
    assert.ok(!device.calls.some(c => ["copy", "submit", "encoder", "createBindGroup"].includes(c.op)));
    // A row of many small glyphs shares a read.
    ctx.getImageData = (x, y, w, h) => {
        reads++;
        assert.deepEqual([x, y, w, h], [0, 0, 32, 1]);
        return new ImageData(w, h);
    };
    engine.stamp(source, 32, 1, Array.from({ length: 32 }, (_, x) =>
        ({ from: [x, 0], page: mask, x, y: 12, width: 1, height: 1 })));
    assert.equal(writes.length, 34);
    assert.equal(reads, 2);
    // Grow the staging buffer for larger sprites of either format.
    ctx.getImageData = (x, y, w, h) => {
        reads++;
        return new ImageData(w, h);
    };
    engine.stamp(source, 512, 160, [
        { from: [0, 0], page: color, x: 0, y: 0, width: 256, height: 160 },
        { from: [256, 0], page: mask, x: 0, y: 0, width: 256, height: 160 },
    ]);
    assert.equal(writes[34][4].length, 256 * 160 * 4);
    assert.equal(writes[35][4].length, 256 * 160);
    assert.equal(reads, 3);
    engine.stamp(source, 512, 160, [{ from: [0, 0], page: color, x: 0, y: 0, width: 512, height: 160 }]);
    engine.stamp(source, 512, 512, [{ from: [0, 0], page: mask, x: 0, y: 0, width: 512, height: 512 }]);
    assert.equal(reads, 5);
    assert.equal(writes[36][4].length, 512 * 160 * 4);
    assert.equal(writes[37][4].length, 512 * 512);
    engine.dispose();
});

test("WebGPU draws a warm frame with one encoder and one submit, and makes nothing for it", async t => {
    const gpu = fakeGpu(), { visible } = browser(t, { gpu });
    setGlobals(t, WEBGPU);
    const renderer = await createRenderer(visible), [device] = gpu.devices;
    assert.equal(renderer.kind, "webgpu");
    assert.deepEqual(visible.attempts, ["webgpu"]);
    assert.equal(visible.context.configured[0].device, device);
    for (const scroll of [0, 0, 1, 2, 3, 4]) renderer.draw(...page(scroll).done(), 1);
    const before = device.calls.length, frames = 10;
    for (let i = 0; i < frames; i++) renderer.draw(...page(5 + i).done(), 1);
    const warm = device.calls.slice(before), count = op => warm.filter(c => c.op === op).length;
    assert.deepEqual([count("encoder"), count("submit")], [frames, frames]);
    assert.equal(count("createTexture") + count("createBuffer") + count("createBindGroup"), 0);
    assert.equal(count("copy") + count("writeTexture"), 0);
    const screens = warm.filter(c => c.op === "pass" && c.pass.screen);
    assert.equal(screens.length, frames);
    assert.ok(screens.every(({ pass }) => pass.draws === 1 && pass.load === "clear"));
    renderer.destroy();
});

test("a lost WebGPU device is replaced on the same canvas, and WebGL2 follows if there is none", async t => {
    for (const again of [true, false]) {
        const gpu = fakeGpu(), { visible } = browser(t, { gpu }), moved = [];
        setGlobals(t, WEBGPU);
        let done;
        const restored = new Promise(ok => { done = ok; });
        const renderer = await createRenderer(visible, { onRestore: () => done(), onCanvas: c => moved.push(c) });
        renderer.draw(...page().done(), 1);
        if (!again) gpu.requestAdapter = async () => null;
        gpu.devices[0].fail();
        await restored;
        assert.equal(renderer.kind, again ? "webgpu" : "webgl2");
        assert.equal(gpu.devices.length, again ? 2 : 1);
        // The first canvas is bound to WebGPU for good.
        assert.deepEqual(moved, again ? [] : [renderer.canvas]);
        assert.equal(renderer.canvas === visible, again);
        renderer.draw(...page().done(), 1);
        if (again) assert.equal(gpu.devices[1].calls.filter(c => c.op === "pass" && c.pass.screen).length, 1);
        else assert.equal(renderer.canvas.context.log("blitFramebuffer").length, 1);
        renderer.destroy();
    }
});

test("without a GPU the 2D canvas draws, and a canvas that is taken keeps its context", async t => {
    const { visible } = browser(t, { webgl: false });
    const renderer = await createRenderer(visible);
    assert.equal(renderer.kind, "canvas2d");
    // Asking the visible canvas for WebGL would not have cost it, but binding it would.
    assert.equal(visible.kind, "2d");
    const texts = renderer.draw(...page().done(), 1), names = new Set(visible.context.calls.map(c => c[0]));
    assert.deepEqual(texts, ["Mosaic", "draws once"]);
    assert.ok(names.has("fillText") && names.has("fillRect") && names.has("clip"));
    assert.equal(renderer.unsettled, false);
    renderer.destroy();

    const forced = browser(t);
    const canvas = await createRenderer(forced.visible, { forceBackend: "canvas" });
    assert.deepEqual([canvas.kind, forced.visible.attempts], ["canvas2d", ["2d"]]);
    canvas.destroy();

    // Someone else drew on it before. WebGL then helps from a canvas of its own.
    const taken = browser(t);
    taken.visible.getContext("2d");
    const helped = await createRenderer(taken.visible);
    assert.equal(helped.kind, "webgl2");
    assert.equal(taken.visible.kind, "2d");
    helped.draw(...new Frame().clear().shape({ rect: [0, 0, 9, 9], fill: solid(1, 1, 1) }).done(), 1);
    assert.equal(taken.visible.context.calls.filter(c => c[0] === "drawImage").length, 1);
    helped.destroy();
});

test("the host follows the renderer to another canvas, and rests once it stands", { skip }, async () => {
    let first, canvases = [];
    const page = await openPage((canvas, ...rest) => {
        first = canvas;
        const equip = node => {
            canvases.push(node);
            Object.assign(node, { dataset: {}, parentNode: {} });
            const flat = node.getContext;
            let gl = null;
            node.getContext = (kind, attributes) => kind === "webgl2" && first.gl !== false ? gl ??= contextGl(node, attributes) : gl ? null : flat(kind);
            node.cloneNode = () => equip(document.createElement("canvas"));
            node.replaceWith = other => { node.replacement = other; };
            Object.defineProperty(node, "gpu", { get: () => gl });
            return node;
        };
        const { createElement } = document;
        document.createElement = tag => {
            const node = createElement(tag);
            if (tag === "canvas" && !node.dataset) {
                const flat = node.getContext;
                node.getContext = (kind, attributes) => kind === "webgl2" && first.gl !== false ? contextGl(node, attributes) : flat(kind);
            }
            return node;
        };
        return mountMosaicHost(equip(canvas), ...rest);
    }, wasm);
    try {
        assert.equal(page.app.renderer, "webgl2");
        assert.equal(first.dataset.renderer, "webgl2");
        page.pass(500);
        const shown = () => first.gpu.log("blitFramebuffer").length;
        assert.ok(shown() > 0);
        // Whatever still moves comes to rest, and then nothing wakes the page.
        for (let i = 0; i < 50 && page.busy; i++) page.pass(200);
        assert.equal(page.busy, false);
        const rest = shown();
        page.pass(1000);
        assert.ok(page.wake > 0);
        assert.ok(shown() - rest <= 4, `${shown() - rest} frames at rest`);

        // The context goes for good, and there is no other.
        first.gl = false;
        first.gpu.lose();
        page.pass(3100);
        for (let i = 0; i < 20 && !first.replacement; i++) await new Promise(setImmediate);
        for (let i = 0; i < 20 && page.app.renderer !== "canvas2d"; i++) await new Promise(setImmediate);
        assert.equal(page.app.renderer, "canvas2d");
        assert.equal(page.app.canvas, first.replacement);
        page.pass(100);
        assert.ok(first.replacement.calls.some(c => c[0] === "fillText"));
        assert.equal(first.replacement.dataset.renderer, "canvas2d");
        // Input comes from the canvas that is there now.
        const reached = { old: false, now: false };
        const down = Object.assign(new Event("pointerdown", { cancelable: true }), { pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: 5, clientY: 5, button: 0, buttons: 1 });
        first.dispatchEvent(down);
        reached.old = first.captured.size > 0;
        first.replacement.dispatchEvent(Object.assign(new Event("pointerdown", { cancelable: true }), { pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: 5, clientY: 5, button: 0, buttons: 1 }));
        reached.now = first.replacement.captured.size > 0;
        assert.deepEqual(reached, { old: false, now: true });
    } finally {
        page.close();
    }
});

// ---- shaders ----

test("the shaders of the engines are valid, and look once where nothing bends", async t => {
    const { visible } = browser(t);
    const renderer = await createRenderer(visible), { programs } = visible.context;
    const validator = spawnSync("glslangValidator", ["--version"]).status === 0;
    assert.equal(programs.length, 8);
    for (const { shaders } of programs) for (const [i, { source }] of shaders.entries()) {
        assert.match(source, /^#version 300 es\n/);
        assert.equal(source.match(/void main\(\)/g)?.length, 1);
        if (!validator) continue;
        const run = spawnSync("glslangValidator", ["--stdin", "-S", i ? "frag" : "vert"], { input: source, encoding: "utf8" });
        assert.equal(run.status, 0, run.stdout + run.stderr);
    }
    const lens = programs.flatMap(p => p.shaders.map(s => s.source)).find(s => s.includes("float deflection"));
    // As many looks as before, and only a shortcut where the count is one.
    assert.match(lens, /clamp\(ceil\(texels\), 1\., 16\.\)/);
    assert.match(lens, /taps == 1/);
    assert.match(GLASS_WGSL, /taps == 1/);
    for (const [name, code] of Object.entries(RESIDENT_WGSL)) {
        assert.equal(code.match(/@vertex/g)?.length > 0, true, name);
        const names = [...code.matchAll(/^(?:fn|struct|const) (\w+)/gm)].map(m => m[1]);
        assert.equal(new Set(names).size, names.length, name);
    }
    renderer.destroy();
});

test("a blur keeps all of the light", () => {
    const out = new Float32Array(BLUR_TAPS + 1);
    for (const sigma of [0.5, 1, 3.3, 8]) {
        const radius = blurWeights(sigma, out);
        assert.ok(radius <= BLUR_TAPS && radius >= Math.min(BLUR_TAPS, Math.floor(2.5 * sigma)));
        // The middle counts once, every other tap on both sides.
        assert.ok(Math.abs(out[0] * (1 + 2 * out.slice(1, radius + 1).reduce((a, b) => a + b, 0)) - 1) < 1e-5);
    }
});

test("WebGL2 reuses a blur outside a relit tile batch and refreshes the one over it", async t => {
    const { visible } = browser(t), renderer = await createRenderer(visible), gl = visible.context;
    renderer.draw(...new Frame().clear().batch(7, 1, [Array(16).fill(.5)]).done(), 1);
    const draw = x => {
        const first = gl.calls.length, snapshots = renderer.stats.snaps;
        const frame = new Frame().clear().quads(7, 1, [0, 0, 200, 200], [x, 50])
            .glass({ rect: [50, 50, 100, 100], sigma: 4 }).glass({ rect: [500, 50, 100, 100], sigma: 4 });
        renderer.draw(...frame.done(), 1);
        const filters = gl.calls.slice(first).filter(([op, , , count]) => op === "drawArrays" && count === 3);
        return [renderer.stats.snaps - snapshots, filters.length];
    };
    assert.deepEqual(draw(10), [2, 6]);
    assert.deepEqual(draw(20), [1, 3]);
    assert.deepEqual(draw(20), [0, 0]);
    renderer.destroy();
});
