// node --test web/mosaic_wave2b_surface.test.js, with MOSAIC_WASM as in mosaic_host.test.mjs.
// Surfaces, contours and the light that they throw: in which order the compositor hands them to an
// engine, what glass gets to see, and how often anything is made. Recording engines and devices stand
// in for the GPU, so what the shaders draw has to be looked at in a browser.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
    CLIP_WORDS, COVER, GLASS, ITEMS, ITEM_WORDS, PAINTED, SURFACE, SURFACE_SLOT, checkBackend, pageSize,
} from "./mosaic_gpu_contract.js";
import { MosaicModule } from "./mosaic_host.js";
import { CONTOUR_BYTES, Compositor, backdropCrop, createRenderer } from "./mosaic_renderer.js";
import { EMISSION, RESIDENT_WGSL, openWebGpu, packContourClip } from "./mosaic_web.js";

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
const skip = existsSync(wasm) ? false : "build/mosaic_web.wasm is missing, run just build-wasm";

// ---- streams ----

const num = v => [v & 0xffff, Math.floor(v / 65536)];
const key = id => [0n, 16n, 32n, 48n].map(s => Number(BigInt(id) >> s & 0xffffn));
const solid = (r, g, b, a = 1) => ({ kind: 1, color: [r, g, b, a] });
const WHITE = solid(1, 1, 1);

/** Encodes records in the words of ABI 6, see web/ABI.md. */
class Frame {
    words = [];

    rec(op, ...content) {
        const flat = content.flat(Infinity);
        this.words.push(op, ...num(flat.length + 3), ...flat);
        return this;
    }
    list(items, encode) { return [...num(items.length), ...items.map(encode)]; }
    paint(p) { return p ? [1, p.color] : [0]; }
    stroke({ width, offset = 0, edges = 15, paint = WHITE }) { return [width, offset, edges, this.paint(paint)]; }
    outline({ rect, radii = [0, 0, 0, 0], exps = [2, 2, 2, 2], rotation = 0 }) { return [rect, radii, exps, rotation]; }

    clear(color = [0.2, 0.2, 0.2, 1]) { return this.rec(1, color); }
    shape(s) {
        return this.rec(2, this.outline(s), 0, this.paint(s.fill), this.list(s.strokes ?? [], x => this.stroke(x)),
            this.list(s.shadows ?? [], x => [x.props, x.color]));
    }
    clip(s) { return this.rec(4, this.outline(s), s.inverted ?? 0); }
    pop() { return this.rec(5); }
    layer({ opacity = 1, masks = [] } = {}) {
        return this.rec(6, opacity, 0, [0, 0, 0, 0], this.list(masks, m =>
            [m.rect, key(0), [0, 0, 1, 1], 1, 0, 0, 0, this.paint(m.paint)]));
    }
    popLayer() { return this.rec(7); }
    popForeground() { return this.rec(11); }
    contour({ id = 5, revision = 1, viewBox = [0, 0, 24, 30], rings = DROP } = {}) {
        return this.rec(21, key(id), key(revision), viewBox, 0, this.list(rings, ring => [num(ring.length), ring]));
    }
    release(id = 5) { return this.rec(22, key(id)); }
    contourClip({ contour: { id = 5, revision = 1 } = {}, ...s }) {
        return this.rec(25, this.outline(s), key(id), key(revision), s.inverted ?? 0);
    }
    surface(s, op = 23) {
        const { contour, material, glass, medium } = s, named = ({ id = 5, revision = 1 }) => [key(id), key(revision)];
        return this.rec(op, this.outline(s), contour ? 2 : s.geometry ?? 0, contour ? named(contour) : [], this.paint(s.fill),
            this.list(s.strokes ?? [], x => this.stroke(x)), this.list(s.shadows ?? [], x => [x.props, x.color]),
            num((material ? 1 : 0) | (glass ? 2 : 0) | (medium ? 4 : 0)), material ?? [],
            glass ? [glass.behind ?? 0, glass.sigma ?? 0, 1, 0, 0, glass.thickness ?? 24, 1.5, 0, 0, 1, 1, 0, 0, 0, 0,
                glass.transmission ?? [0.9, 1, 1, 1]] : [],
            medium ? [medium.plane, medium.transmission ?? [0.5, 0.8, 1, 8], medium.inner ? [1, named(medium.inner)] : 0] : [],
            this.list(s.lights ?? [], l => l), this.list(s.spills ?? [], x => [x, this.paint(WHITE)]));
    }
    foreground(s) { return this.surface(s, 24); }
    done() { return new Float32Array(this.words); }
}

/** A teardrop, roughly. A ring ends where it starts. */
const DROP = [[[12, 0], [22, 18], [12, 30], [2, 18], [12, 0]]];
const mat = (profile = 4, bevel = 10, depth = 24, recess = 0) => [profile, bevel, depth, 0.5, 1, 1, 1, 0, recess, 0, 0, 0];
const LIGHT = [100, 20, 60, 0, 0, 0, 0, 0, 1, 1, 1, -1, 0, 1, 0, 0];
const spill = (reach = 20, energy = 1) => [100, 20, 60, 0, 0, 0, 0, 200, energy, energy, energy, reach, 1, 0, 0, 0];
const SHADOW = { props: [4, 6, 12, 0], color: [0, 0, 0, 0.5] };
const lens = (x, y, more) => ({ rect: [x, y, 60, 60], radii: [30, 30, 30, 30], material: mat(), glass: {}, ...more });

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
            if (name === "getImageData") return new ImageData(args[2], args[3]);
            return { addColorStop() {}, setTransform() {} };
        },
        set(_, name, value) { props[name] = value; return true; },
    });
}

/** A document whose canvases keep the kind of context that they gave out first. */
function browser(t, gpu = null) {
    function createElement() {
        const canvas = Object.assign(new EventTarget(), {
            width: 300, height: 150, dataset: {}, kind: null, context: null, parentNode: null,
            getContext(kind) {
                if (canvas.kind) return canvas.kind === kind ? canvas.context : null;
                const context = kind === "2d" ? context2d(canvas) : kind === "webgpu" ? gpu?.context(canvas) : null;
                if (context) canvas.kind = kind;
                return canvas.context = context;
            },
            cloneNode: () => Object.assign(createElement(), { width: canvas.width, height: canvas.height }),
            replaceWith() {}, focus() {},
        });
        return canvas;
    }
    setGlobals(t, { document: { createElement, activeElement: null }, ImageData,
        DOMMatrix: class { translate() { return this; } scale() { return this; } }, navigator: gpu ? { gpu } : {} });
    return Object.assign(createElement(), { width: 800, height: 600, parentNode: {} });
}

/** A `navigator.gpu` that keeps the draws of its passes by the entry points of their pipelines. */
function fakeGpu(t) {
    setGlobals(t, {
        GPUBufferUsage: { COPY_DST: 1, UNIFORM: 2, STORAGE: 4, VERTEX: 8 },
        GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4, COPY_SRC: 8 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    });
    const devices = [];
    return {
        devices, getPreferredCanvasFormat: () => "bgra8unorm",
        context: canvas => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({ screen: canvas }) }) }),
        requestAdapter: async () => ({ requestDevice: async () => {
            const calls = [], log = (op, more) => { calls.push({ op, ...more }); };
            let lose;
            const device = {
                calls, limits: { maxTextureDimension2D: 8192 },
                lost: new Promise(ok => { lose = ok; }), fail: () => lose({ reason: "unknown" }), destroy: () => lose({ reason: "destroyed" }),
                count: (...ops) => calls.filter(c => ops.includes(c.op)).length,
                get entries() { return calls.filter(c => c.op === "pass").map(c => c.entries); },
                createBuffer: made => { log("createBuffer"); return { ...made, destroy() {} }; },
                createTexture: made => { log("createTexture", made); return { ...made, createView: () => ({ made }), destroy() {} }; },
                createShaderModule: made => made, createRenderPipeline: made => ({ ...made, getBindGroupLayout: () => ({}) }),
                createBindGroupLayout: made => made, createPipelineLayout: made => made, createSampler: () => ({}),
                createBindGroup: made => { log("createBindGroup"); return made; },
                pushErrorScope() {}, popErrorScope: async () => null,
                createCommandEncoder() {
                    log("encoder");
                    return {
                        copyTextureToTexture(src, dst, size) {
                            assert.ok(src.texture.usage & GPUTextureUsage.COPY_SRC);
                            assert.ok(dst.texture.usage & GPUTextureUsage.COPY_DST);
                            log("save", { origin: src.origin, size });
                        },
                        beginRenderPass({ colorAttachments: [{ view, loadOp }] }) {
                            const entries = [];
                            let entry;
                            log("pass", { entries, loadOp, screen: Boolean(view.screen) });
                            return { setPipeline(p) {
                                    entry = p.fragment.entryPoint;
                                    if (entry.startsWith("fs_shadow")) log(entry, p.fragment.targets[0]);
                                }, draw() { entries.push(entry); },
                                setBindGroup(index, group, offsets) {
                                    if (entry === "fs_face" && index === 1) log("face", { offset: offsets[0] / 4 });
                                },
                                setVertexBuffer() {}, setScissorRect() {}, end() {} };
                        },
                        finish() {},
                    };
                },
                queue: {
                    writeBuffer: (buffer, offset, data) => log("writeBuffer", { buffer, data }), submit: () => log("submit"),
                    writeTexture: ({ origin }, bytes, layout, size) => log("writeTexture", { origin, size, bytes }),
                    copyExternalImageToTexture: ({ source }) => log("copy", { source }),
                },
            };
            devices.push(device);
            return device;
        } }),
    };
}

const ALL = { surfaces: true, contours: true, lightSpill: true, emission: true };

/** An engine that keeps the frames it gets. Lists are copied, because the compositor uses them again. */
function recorder({ capabilities = ALL, paged = true } = {}) {
    const engine = {
        kind: "webgpu", capabilities, frames: [], uploads: [], released: [],
        isLost: () => false, dispose() {}, stamp() {}, dropPage() {}, dropPicture() {}, uploadQuadBatch() {}, releaseQuadBatch() {},
        createPage(color) {
            const [width, height] = pageSize(color);
            return { width, height };
        },
        createPicture: (width, height, bytes) => ({ width, height, bytes }),
        uploadContour(id, revision, rgba, width, height, viewBox, { scale, origin }) {
            engine.uploads.push({ id, revision, rgba, width, height, viewBox, scale, origin });
            return paged ? { id, revision, x: 0, y: 0, width, height, viewBox, scale, origin, uv: [1, 1, 0, 0], page: true } : undefined;
        },
        releaseContour(id) { engine.released.push(id); },
        render(frame) { engine.frames.push({ ...frame, words: frame.words.slice(), items: frame.items.slice() }); },
        get frame() { return engine.frames.at(-1); },
        /** Kinds of the draws, pass by pass. */
        get kinds() { return engine.frame.passes.map(p => p.draws.map(d => d.kind)); },
        /** Four words from `index` on in the list of the frame. */
        word: index => Array.from(engine.frame.words.subarray(4 * index, 4 * index + 4)),
        slot: (draw, name) => engine.word(draw.first + SURFACE_SLOT[name]),
        items(draw) {
            const size = 4 * ITEM_WORDS;
            return Array.from({ length: draw.count }, (_, i) =>
                Array.from(engine.frame.items.subarray((draw.first + i) * size, (draw.first + i + 1) * size)));
        },
    };
    return engine;
}

/** Distances of the size that the module would make, all far outside. */
function atlas({ viewBox }, scale, padding) {
    const gutter = padding + 1, width = Math.ceil(viewBox[2] * scale) + 2 * gutter, height = Math.ceil(viewBox[3] * scale) + 2 * gutter;
    return { rgba: new Uint8Array(4 * width * height).fill(255), width, height, scale,
        origin: [viewBox[0] - gutter / scale, viewBox[1] - gutter / scale] };
}

const NOTHING = new Uint8Array();

/** A renderer on `engine`, with contours made by `build`. */
function compose(t, options) {
    browser(t);
    const engine = recorder(options), reduced = new Set(), media = { images: new Map(), glyphs: new Map(), revision: 0 };
    const compositor = new Compositor(media, message => { if (message) reduced.add(message); });
    compositor.engine = engine;
    return { engine, compositor, media, reduced, draw: (frame, dpr = 1) => {
        compositor.draw(frame.done(), NOTHING, NOTHING, 800 * dpr, 600 * dpr, dpr);
        return engine.frame;
    } };
}
/** Puts the distances that `build` would have made for `frame` where the compositor looks for them. */
function known(media, frame, id = 5n, revision = 1n) {
    media.contours.set(id, { id, revision, viewBox: [0, 0, 24, 30], dpr: 1, atlas: atlas({ viewBox: [0, 0, 24, 30] }, 4, 8) });
    return frame;
}

const covers = (snap, [x, y, w, h]) => snap.x <= x && snap.y <= y && snap.x + snap.width >= x + w && snap.y + snap.height >= y + h;

// ---- what glass sees ----

test("glass takes its picture before its own light and shadow, which it then covers", t => {
    const { engine, draw } = compose(t);
    const page = (opacity, energy = 1) => new Frame().clear().shape({ rect: [0, 0, 400, 300], fill: solid(1, 0, 0) })
        .surface(lens(100, 100, { shadows: [{ ...SHADOW, color: [0, 0, 0, opacity] }], spills: [spill(20, energy)], lights: [LIGHT],
            strokes: [{ width: 1, offset: -0.5 }] }))
        .shape({ rect: [120, 120, 20, 20], fill: WHITE });
    const { passes } = draw(page(0.5));
    // What is below the glass ends a pass, and the picture of the next one is taken before its first draw.
    assert.equal(passes.length, 2);
    assert.deepEqual(passes[0].draws.map(d => d.kind), [ITEMS]);
    const [light, shadow, face, trim] = passes[1].draws;
    assert.deepEqual(passes[1].draws.map(d => d.kind), [SURFACE, ITEMS, SURFACE, ITEMS]);
    assert.equal(passes[1].snaps.length, 1);
    assert.equal(face.snap, passes[1].snaps[0]);
    assert.ok(covers(face.snap, [100, 100, 60, 60]));

    // The light has no face, and the face throws no light.
    assert.deepEqual([light.snap, engine.slot(light, "outline")[2], engine.slot(light, "lights")[3]], [null, 0, 1]);
    assert.deepEqual([engine.slot(face, "outline")[2], engine.slot(face, "lights").slice(1)], [3, [1, 0, 0]]);
    assert.ok(light.area[0] <= 80 && light.area[2] >= 180, "the light reaches 20 px around");
    assert.ok(face.area[0] >= 99 && face.area[2] <= 161);
    assert.equal(engine.items(shadow)[0][4], COVER.SMOOTH);
    // The rim, and then what stands on the glass.
    const [x0, , x1] = engine.items(trim).at(-1);
    assert.ok(x0 <= 120 && x0 > 110 && x1 >= 140 && x1 < 150);

    // However dark the shadow or bright the light is, the glass looks at the same thing.
    const seen = () => {
        const [below, above] = engine.frame.passes;
        // Boxes leave the words in the middle as they were.
        const items = below.draws.map(d => engine.items(d).map(item => item.slice(0, 16).concat(item.slice(24))));
        return JSON.stringify([items, above.snaps, above.draws.find(d => d.snap && d.kind === SURFACE).area]);
    };
    const first = seen();
    for (const [opacity, energy] of [[0, 1], [1, 1], [0.5, 0], [0.5, 40]]) {
        draw(page(opacity, energy));
        assert.equal(seen(), first, `${opacity} ${energy}`);
    }
});

test("plain clear glass stays with the cheaper program, below the same order", t => {
    const { engine, draw } = compose(t), clear = { glass: { transmission: [1, 1, 1, 8] } };
    draw(new Frame().clear().shape({ rect: [0, 0, 400, 300], fill: WHITE })
        .surface(lens(100, 100, { ...clear, shadows: [SHADOW], lights: [LIGHT], spills: [spill()] })));
    assert.deepEqual(engine.kinds, [[ITEMS], [SURFACE, ITEMS, GLASS]]);
    assert.equal(engine.frame.passes[1].draws[2].snap, engine.frame.passes[1].snaps[0]);
    // Anything that it cannot do gets the other one.
    for (const more of [{}, { ...clear, geometry: 1 }, { ...clear, medium: { plane: [0, 0, 1, 20] } }, { ...clear, material: mat(8) }]) {
        draw(new Frame().clear().surface(lens(100, 100, more)));
        assert.equal(engine.frame.passes.at(-1).draws[0].kind, SURFACE, JSON.stringify(more));
    }
});

test("clear caustic glass uses the material shader and preserves transmitted spill across updates", t => {
    const { engine, draw } = compose(t);
    for (const [caustic, tag] of [[0.75, 2], [0.75, 1.5], [0.5, -1], [0, 1]]) {
        const { passes } = draw(new Frame().clear().surface(lens(100, 100, {
            material: mat().with(10, caustic), glass: { transmission: [1, 1, 1, 8] },
            lights: [LIGHT], spills: [spill().with(15, tag)],
        })));
        const [light, face] = passes.at(-1).draws;
        assert.equal(face.kind, caustic ? SURFACE : GLASS);
        if (caustic) assert.equal(engine.word(face.first + SURFACE_SLOT.material + 2)[2], caustic);
        const start = engine.slot(light, "lights")[2];
        assert.equal(engine.word(start + 3)[3], tag);
    }
});

test("volume, meniscus and internal focus share one surface draw at every density", t => {
    const { engine, draw } = compose(t);
    for (const dpr of [1, 2, 3]) {
        for (const [level, depth, gain] of [[-1, 64, 0], [30, 48, 1.25], [61, 32, 1]]) {
            const frame = new Frame().clear().surface(lens(100, 100, {
                material: mat(4, 30, depth).with(10, gain), glass: { thickness: 16 },
                medium: { plane: [3, 0, 1, level], transmission: [0.5, 0.005, 0.016, 16] },
                lights: [LIGHT],
            }));
            const { passes } = draw(frame, dpr);
            const faces = passes.flatMap(p => p.draws);
            assert.equal(faces.length, 1);
            assert.equal(passes.flatMap(p => p.snaps).length, 1);
            const [face] = faces;
            assert.equal(face.kind, SURFACE);
            assert.deepEqual(engine.slot(face, "material").slice(0, 3), [4, 30, depth]);
            assert.equal(engine.word(face.first + SURFACE_SLOT.material + 2)[2], gain);
            assert.equal(engine.word(face.first + SURFACE_SLOT.glass + 1)[1], 16);
            assert.deepEqual(engine.slot(face, "medium"), [3, 0, 1, level]);
            assert.deepEqual(engine.word(face.first + SURFACE_SLOT.medium + 1), [0.5, 0.005, 0.016, 16].map(Math.fround));
            assert.equal(engine.slot(face, "lights")[1], 1);
            assert.equal(engine.slot(face, "inner")[3], dpr);
        }
    }
});

test("both browser shaders use the liquid equations exercised by the native pixel tests", async () => {
    const source = path => readFile(new URL(path, import.meta.url), "utf8");
    const [native, gl] = await Promise.all([
        source("../packages/mosaic_render_wgpu/shaders/shape.wgsl"), source("./mosaic_webgl.js"),
    ]);
    const gpu = RESIDENT_WGSL.surface;
    // Ignore language-specific declarations, preserving expressions, constants and order.
    function body(code, name) {
        const start = code.indexOf(" " + name + "(");
        assert.ok(start >= 0, name);
        const open = code.indexOf("{", start);
        return code.slice(open, code.indexOf("\n}", open))
            .replace(/\/\/[^\n]*/g, "").replace(/\b(?:let|var|float|vec[23]) (\w+) =/g, "$1 =")
            .replace(/vec([23])f/g, "vec$1").replaceAll("inverseSqrt", "inversesqrt").replace(/\s+/g, "");
    }
    for (const name of ["liquid_level", "liquid_ray", "liquid_section", "liquid_volume", "liquid_light"]) {
        for (const shader of [gpu, gl]) assert.equal(body(shader, name), body(native, name), name);
    }
    for (const shader of [gpu, gl]) {
        assert.match(shader, /fwidth(?:Coarse)?\(section.edge\)/);
        assert.match(shader, /through \*= fluid\.focus/);
        assert.match(shader, /liquid_light\(fluid, /);
    }
});

test("a shadow stays out of clear glass where the page or a layer has holes", t => {
    const { engine, draw } = compose(t), dark = lens(100, 100, { shadows: [SHADOW] });
    const clips = () => engine.items(engine.frame.passes.at(-1).draws[0]).map(item => item[7]);
    draw(new Frame().clear().surface(dark));
    // Nothing shows through glass over a page without holes, so its shadow needs no clip.
    assert.ok(clips().every(n => n === 0));
    draw(new Frame().clear([0, 0, 0, 0]).surface(dark));
    assert.ok(clips().length > 0 && clips().every(n => n === 1));
    const [first] = engine.items(engine.frame.passes.at(-1).draws[0]);
    assert.equal(engine.word(first[6] + CLIP_WORDS - 1)[2], 1, "the clip keeps what is outside");
    draw(new Frame().clear().layer().surface(dark).popLayer());
    const layer = engine.frame.passes.find(p => p.target && p.draws.length);
    assert.ok(engine.items(layer.draws[0]).every(item => item[7] === 1));
});

test("a picture waits until its page is cleared", t => {
    const { engine, draw } = compose(t);
    for (const glass of [{}, { behind: 1 }, { transmission: [1, 1, 1, 8] }]) {
        const { passes } = draw(new Frame().clear([0, 0.5, 0, 1]).surface(lens(100, 100, { glass })));
        assert.deepEqual([passes.length, passes[0].snaps.length, passes[0].draws.length], [2, 0, 0], JSON.stringify(glass));
        assert.equal(passes[0].clear[3], 1);
        assert.deepEqual([passes[1].clear, passes[1].snaps.length], [null, 1]);
    }
    assert.equal(engine.frame.passes.length, 2);
});

test("small glass side by side shares one picture, until something is drawn where it looks", t => {
    const { engine, draw } = compose(t), dock = () => new Frame().clear().shape({ rect: [20, 100, 500, 80], fill: WHITE });
    const jewel = i => ({ rect: [40 + 48 * i, 120, 40, 40], radii: [20, 20, 20, 20], material: mat(4, 10, 12),
        glass: { thickness: 12 }, lights: [LIGHT] });
    const five = dock();
    for (let i = 0; i < 5; i++) five.surface(jewel(i));
    draw(five);
    assert.deepEqual(engine.kinds, [[ITEMS], Array(5).fill(SURFACE)]);
    const [snap] = engine.frame.passes[1].snaps;
    assert.equal(engine.frame.passes[1].snaps.length, 1);
    for (const [i, one] of engine.frame.passes[1].draws.entries()) {
        assert.equal(one.snap, snap);
        assert.ok(covers(snap, jewel(i).rect));
    }
    assert.ok(snap.width < 320 && snap.height < 100, `${snap.width} x ${snap.height}`);

    // Shadows and light of one reach into what the next one looks at, so that has to look again.
    const cast = dock();
    for (let i = 0; i < 3; i++) cast.surface({ ...jewel(i), shadows: [{ props: [0, 0, 60, 0], color: [0, 0, 0, 0.5] }] });
    draw(cast);
    assert.equal(engine.frame.passes.length, 4);
    // Something between them that nobody looks at changes nothing, and something that is looked at does.
    for (const [y, passes] of [[400, 2], [130, 3]]) {
        draw(dock().surface(jewel(0)).shape({ rect: [95, y, 10, 10], fill: solid(1, 0, 0) }).surface(jewel(1)));
        assert.equal(engine.frame.passes.length, passes, `${y}`);
    }
    // One picture for both corners of the page would be of nearly all of it.
    draw(dock().surface(lens(20, 20)).surface(lens(700, 500)));
    assert.equal(engine.frame.passes.flatMap(p => p.snaps).length, 2);
    // Another blur is another picture.
    draw(dock().surface(jewel(0)).surface({ ...jewel(1), glass: { thickness: 12, sigma: 6 } }));
    assert.equal(engine.frame.passes.flatMap(p => p.snaps).length, 2);
    // Behind siblings see the page as it was before the first of them, whatever they cast.
    draw(dock().surface({ ...jewel(0), glass: { behind: 1, thickness: 12 }, shadows: [SHADOW] })
        .surface({ ...jewel(1), glass: { behind: 1, thickness: 12 }, shadows: [SHADOW] }));
    assert.equal(engine.frame.passes.length, 2);
});

test("the picture of a contour or a groove reaches as far as the bend, which adds up there", () => {
    const s = { rect: [300, 150, 60, 60], rotation: 0, sigma: 0, scale: 1, translate: [0, 0], bezel: 10, thickness: 40, index: 1.5,
        dispersion: 0, profile: 4, displacement: { amplitude: 0, width: 0, power: 1, kind: 0 }, kernel: { kind: 0, strength: 0 }, geometry: 0 };
    const at = more => backdropCrop({ ...s, ...more }, 800, 600, 1), bend = 40 * Math.sqrt(1.5 ** 2 - 1);
    // The dome of a box bends toward its middle: 44.7 px from there, more than the 30 of its half.
    assert.ok(at({}).width < 2 * bend + 24);
    for (const more of [{ geometry: 2 }, { profile: 2, geometry: 2 }, { profile: 5 }, { profile: 9 }]) {
        const crop = at(more);
        assert.ok(crop.x <= 300 - bend && crop.x + crop.width >= 360 + bend, JSON.stringify(more));
        assert.ok(crop.width < 60 + 2 * bend + 24);
    }
    // Blue bends the most.
    assert.ok(at({ geometry: 2, dispersion: 1, thickness: 200 }).width > at({ geometry: 2, thickness: 200 }).width);
});

test("a material without light is a flat shape, unless its floor or its ambient light is darker", t => {
    const { engine, draw } = compose(t), s = { rect: [100, 100, 80, 60], fill: WHITE }, ambient = mat(9);
    ambient[4] = 0.5;
    for (const [material, kind] of [[undefined, ITEMS], [mat(9), ITEMS], [mat(9, 10, 24, 0.5), SURFACE], [ambient, SURFACE]]) {
        draw(new Frame().clear().surface({ ...s, material }));
        assert.deepEqual(engine.kinds, [[kind]], `${material}`);
    }
});

// ---- light ----

test("light goes at once, unless something covers it in between", t => {
    const { engine, draw } = compose(t);
    const card = (x, y) => ({ rect: [x, y, 60, 60], fill: WHITE, material: mat(1), lights: [LIGHT], spills: [spill(10)] });
    draw(new Frame().clear().surface(card(20, 20)).surface(card(220, 20)).surface(card(420, 20)));
    const [{ draws }] = engine.frame.passes;
    assert.deepEqual(draws.map(d => engine.slot(d, "lights")[3]), [1, 1, 1, 0, 0, 0]);
    // The second one lights the first, so it has to come after that.
    draw(new Frame().clear().surface(card(20, 20)).surface(card(84, 20)));
    assert.deepEqual(engine.frame.passes[0].draws.map(d => engine.slot(d, "lights")[3]), [1, 0, 1, 0]);
    // Light that reaches nowhere on the page is not drawn.
    draw(new Frame().clear().surface(card(900, 20)));
    assert.deepEqual(engine.kinds, [[]]);
    // Nor is there any over the clip of a parent.
    draw(new Frame().clear().clip({ rect: [0, 0, 50, 50] }).surface(card(20, 20)).pop());
    assert.ok(engine.frame.passes[0].draws.every(({ area: [, , right, bottom] }) => right <= 50 && bottom <= 50));
});

test("a layer passes its light on besides its colors, cut by its masks and without an end at their edge", t => {
    const lit = { rect: [100, 100, 60, 60], fill: WHITE, material: mat(1), lights: [LIGHT], spills: [spill(20)] };
    const { engine, draw } = compose(t);
    draw(new Frame().clear().layer({ opacity: 0.5 }).surface(lit).popLayer());
    const last = () => engine.frame.passes.at(-1).draws;
    assert.deepEqual(last().map(d => d.kind), [PAINTED, EMISSION]);
    const [[x0, y0, x1, y1, cover]] = engine.items(last()[1]);
    assert.deepEqual([last()[0].picture, cover], [last()[1].picture, COVER.ALL]);
    assert.ok(x0 <= 80 && y0 <= 80 && x1 >= 180 && y1 >= 180 && x1 < 200);
    // Layers in layers pass it on as well.
    draw(new Frame().clear().layer().layer().surface(lit).popLayer().popLayer());
    assert.equal(engine.kinds.flat().filter(kind => kind === EMISSION).length, 2);
    // Without light there is nothing to add.
    draw(new Frame().clear().layer().shape({ rect: [100, 100, 60, 60], fill: WHITE }).popLayer());
    assert.deepEqual(engine.kinds.flat(), [ITEMS, PAINTED]);
    // Light goes past the mask, by what the mask is at its edge.
    draw(new Frame().clear().layer({ masks: [{ rect: [100, 100, 60, 60], paint: WHITE }] }).surface(lit).popLayer());
    const [mask, beyond] = last().map(d => engine.items(d)[0]);
    assert.ok(beyond[0] < mask[0] && beyond[1] < mask[1] && beyond[2] > mask[2] && beyond[3] > mask[3]);

    // An engine that keeps light and colors in one place has nothing else to add.
    const plain = compose(t, { capabilities: { surfaces: true, contours: true, lightSpill: true } });
    plain.draw(new Frame().clear().layer().surface(lit).popLayer());
    assert.ok(!plain.engine.kinds.flat().includes(EMISSION));
});

test("a foreground is the glass over what was drawn on it, with its light and shadow below", t => {
    const { engine, draw } = compose(t);
    draw(new Frame().clear().foreground(lens(100, 100, { shadows: [SHADOW], spills: [spill()] }))
        .shape({ rect: [110, 110, 30, 30], fill: solid(0, 1, 0) }).popForeground());
    const { passes } = engine.frame, page = passes.at(-1);
    assert.deepEqual(passes.map(p => [Boolean(p.target), p.draws.length]), [[true, 1], [false, 3]]);
    assert.deepEqual(page.draws.map(d => d.kind), [SURFACE, ITEMS, SURFACE]);
    assert.equal(page.snaps[0].source, passes[0].target);
});

// ---- contours ----

test("a contour is built once for each revision and reaches the engine once", async t => {
    const gpu = fakeGpu(t), builds = [];
    let done;
    const renderer = await createRenderer(browser(t, gpu), { onRestore: () => done() });
    const restored = fail => new Promise(ok => { done = ok; fail(); });
    const build = (upload, scale, padding) => {
        builds.push({ id: upload.id, revision: upload.revision, scale, padding });
        return atlas(upload, scale, padding);
    };
    const show = (frame, dpr = 1) => {
        const words = frame.done(), built = renderer.prepareContours(words, NOTHING, dpr, build);
        renderer.draw(words, NOTHING, NOTHING, dpr);
        return built;
    };
    const page = (light, { upload = true, revision = 1, rect = [100, 100, 120, 150] } = {}) => {
        const f = new Frame().clear();
        if (upload) f.contour({ revision });
        return f.surface({ rect, contour: { revision }, material: mat(), glass: {}, medium: { plane: [0, 0, 1, 15] },
            lights: [LIGHT.with(0, light)], spills: [spill(30)] });
    };
    assert.equal(renderer.kind, "webgpu");
    assert.equal(show(page(0)), true);
    // As fine as it is on the page, 5 px for each unit, with room for the light around it.
    assert.deepEqual(builds, [{ id: 5n, revision: 1n, scale: 5, padding: 30 }]);
    assert.equal(renderer.stats.contours, 1);
    // Whoever replays a stream sends the upload again. Lights, places and levels come without one.
    for (let i = 1; i < 20; i++) assert.equal(show(page(10 * i, { upload: i % 5 === 0, rect: [100 + i, 100, 120, 150] })), false);
    assert.deepEqual([builds.length, renderer.stats.contours], [1, 1]);
    assert.equal(show(page(0, { revision: 2 })), true);
    assert.deepEqual([builds.length, builds[1].revision, renderer.stats.contours], [2, 2n, 2]);
    // A finer screen needs finer distances, but not for a little more.
    assert.equal(show(page(0, { upload: false, revision: 2 }), 1.25), false);
    assert.equal(show(page(0, { upload: false, revision: 2 }), 2), true);
    assert.equal(builds[2].scale, 10);

    // The device goes. The next one gets the same distances, and the module does not build them again.
    await restored(() => gpu.devices[0].fail());
    assert.equal(gpu.devices.length, 2);
    assert.equal(renderer.kind, "webgpu");
    assert.equal(show(page(0, { upload: false, revision: 2 }), 2), false);
    assert.equal(builds.length, 3);
    const sent = device => device.calls.filter(c => c.op === "writeTexture").map(c => c.bytes);
    assert.deepEqual(sent(gpu.devices[1]), [sent(gpu.devices[0]).at(-1)]);

    // Once released, the same revision is something new.
    show(new Frame().clear().release());
    assert.equal(show(page(0, { revision: 2 }), 2), true);
    renderer.destroy();
});

test("a stream that makes no sense ends the search for contours", async t => {
    const renderer = await createRenderer(browser(t, fakeGpu(t)));
    for (const words of [[1, 0, 0], [1, NaN, 0], [1, 7, 0, 0, 0, 0, 1, 2], []])
        assert.equal(renderer.prepareContours(new Float32Array(words), NOTHING, 1, assert.fail), false);
    // The decoder says what is wrong with an upload.
    assert.throws(() => renderer.prepareContours(new Float32Array([21, 0, 0]), NOTHING, 1, assert.fail), RangeError);
    renderer.destroy();
});

test("contours that nobody shows make room for others, and those in use stay", t => {
    const { engine, media, compositor, draw } = compose(t), side = 1200;
    const big = id => {
        const viewBox = [0, 0, 24, 30];
        media.contours.set(BigInt(id), { id: BigInt(id), revision: 1n, viewBox, dpr: 1,
            atlas: { rgba: new Uint8Array(4 * side * side), width: side, height: side, scale: 40, origin: [0, 0] } });
    };
    const show = (...ids) => {
        const f = new Frame().clear();
        for (const id of ids) f.contour({ id });
        ids.forEach((id, i) => f.surface({ rect: [20 + 100 * i, 20, 48, 60], contour: { id }, fill: WHITE }));
        for (const id of ids) if (!media.contours.has(BigInt(id))) big(id);
        draw(f);
    };
    assert.ok(4 * side * side < CONTOUR_BYTES && 2 * 4 * side * side > CONTOUR_BYTES);
    // Two are too much, but this frame needs both.
    show(1, 2);
    assert.deepEqual([engine.uploads.length, engine.released], [2, []]);
    show(2);
    assert.deepEqual(engine.released, [1n]);
    show(3);
    assert.deepEqual(engine.released, [1n, 2n]);
    // What went comes back from here, without the module.
    show(1);
    assert.deepEqual([engine.uploads.map(u => u.id), engine.released], [[1n, 2n, 3n, 1n], [1n, 2n, 3n]]);
    draw(new Frame().clear().release(1));
    assert.equal(engine.released.at(-1), 1n);
    assert.ok(!media.contours.has(1n));
    assert.equal(compositor.stats.contours, 4);
});

test("a surface with a contour has its shadow and strokes drawn by its distances", t => {
    const { engine, media, draw } = compose(t);
    const s = { rect: [100, 100, 96, 120], contour: {}, fill: WHITE, material: mat(1), shadows: [SHADOW], lights: [LIGHT],
        strokes: [{ width: 2, offset: 1, paint: solid(1, 0, 0) }, { width: 0 }], medium: { inner: {}, plane: [0, 0, 1, 10] } };
    draw(known(media, new Frame().clear().contour().surface(s)));
    assert.deepEqual(engine.kinds, [[SURFACE]]);
    const [one] = engine.frame.passes[0].draws;
    assert.deepEqual(one.shadows, [SHADOW]);
    assert.deepEqual(one.strokes.map(({ detail }) => detail), [[2, 1, 15, 0]]);
    assert.deepEqual(engine.word(one.strokes[0].ink[0] + 1), [1, 0, 0, 1]);
    // The area has room for them, and the header for both contours.
    assert.ok(one.area[0] <= 100 - 12 && one.area[3] >= 220 + 12);
    const [rotation, geometry, flags, page] = engine.slot(one, "outline");
    assert.deepEqual([rotation, geometry, flags, page], [0, 2, 5, 0]);
    assert.deepEqual(engine.slot(one, "inner"), [0, 4, 4, 1]);
    assert.deepEqual(engine.slot(one, "write"), one.area);
});

test("clips to contours cut everything in them, and keep what is outside if inverted", t => {
    const rect = [100, 100, 96, 120], inside = { rect: [90, 90, 200, 200], fill: WHITE };
    const page = inverted => new Frame().clear().contour().contourClip({ rect, inverted, rotation: 0.5 }).shape(inside)
        .surface(lens(120, 120)).pop().shape(inside);
    const { engine, media, draw } = compose(t), tile = () => ({ ...engine.uploads[0], x: 0, y: 0 });
    for (const inverted of [0, 1]) {
        draw(known(media, page(inverted)));
        const all = engine.frame.passes.flatMap(p => p.draws), [cut, open] = [engine.items(all[0])[0], engine.items(all.at(-1)).at(-1)];
        const face = all.find(d => d.kind === SURFACE), words = new Float32Array(4 * CLIP_WORDS);
        packContourClip(words, 0, { rect, rotation: 0.5, inverted }, tile(), 1);
        const at = first => Array.from({ length: CLIP_WORDS }, (_, i) => engine.word(first + i)).flat();
        assert.deepEqual([cut[7], open[7], face.clipCount], [1, 0, 1]);
        assert.deepEqual(at(cut[6]), [...words]);
        assert.deepEqual(at(face.clips), [...words]);
        assert.deepEqual(engine.slot(face, "paint").slice(2), [face.clips, 1]);
        assert.deepEqual([words[14], words[15]], [inverted, 1]);
        // Only a clip that keeps the inside narrows what is drawn.
        assert.equal(cut[0] > 90 || cut[2] < 290, !inverted);
    }
    // The middle of the box is the middle of the view box, and 24 units on 96 px are 1 texel per pixel at 4 per unit.
    const words = new Float32Array(4 * CLIP_WORDS);
    packContourClip(words, 0, { rect, inverted: 0 }, tile(), 1);
    assert.deepEqual([...words.slice(0, 8)], [148, 160, 48, 60, 9 + 48, 9 + 60, 1, 0]);

    // Engines without one page for all contours get the records.
    const other = compose(t, { paged: false });
    other.draw(known(other.media, page(1)));
    const draws = other.engine.frame.passes.flatMap(p => p.draws);
    assert.deepEqual([draws[0], draws.at(-1)].map(d => (d.contourClips ?? []).map(c => [c.contour.id, c.inverted])), [[[5n, 1]], []]);
    assert.equal(draws[0].clipCount ?? 0, 0);
});

// ---- who can do what ----

test("engines tell what they can, and the rest is drawn as before with a word about it", async t => {
    const gpu = fakeGpu(t), visible = browser(t, gpu), found = await openWebGpu(document.createElement("canvas"));
    const engine = found.resident(visible);
    assert.deepEqual(engine.capabilities, { quadBatches: true, easedRim: true, ...ALL, resident: true });
    for (const name of ["uploadContour", "releaseContour", "drawSurface", "pushContourClip", "popClip"])
        assert.equal(typeof engine[name], "function", name);
    // The driver for a 2D canvas leaves surfaces out, and promises none of these.
    const blitting = checkBackend(await found.blitting(() => {}));
    for (const name of ["surfaces", "contours", "lightSpill"]) assert.equal(blitting.capabilities[name], false, name);
    engine.dispose();

    const everything = () => new Frame().clear().contour()
        .surface(lens(100, 100, { shadows: [SHADOW], strokes: [{ width: 1 }], spills: [spill()], lights: [LIGHT] }))
        .surface({ rect: [200, 100, 48, 60], contour: {}, fill: WHITE })
        .surface({ rect: [300, 100, 48, 60], material: mat(9, 10, 24, 0.5), spills: [spill()] })
        .contourClip({ rect: [200, 200, 48, 60] }).shape({ rect: [200, 200, 48, 60], fill: WHITE }).pop()
        .foreground(lens(400, 100)).shape({ rect: [410, 110, 9, 9], fill: WHITE }).popForeground();
    const lighting = "Surface lighting, transmission, contours and spill are unavailable on this backend.";
    for (const capabilities of [null, {}, { surfaces: false, contours: false, lightSpill: false }]) {
        const { engine, reduced, draw } = compose(t, { capabilities });
        draw(everything());
        const kinds = engine.kinds.flat();
        assert.ok(!kinds.includes(SURFACE) && kinds.filter(kind => kind === GLASS).length === 2);
        assert.equal(engine.uploads.length, 0);
        assert.deepEqual([...reduced].sort(), ["Contour clips use bounding boxes on this backend.", lighting]);
        // The shadow still comes after the glass that must not see it.
        const at = engine.frame.passes.findIndex(p => p.draws.some(d => d.kind === GLASS));
        assert.equal(engine.frame.passes[at].draws[0].kind, GLASS);
    }
    // Light alone may be missing. What throws none is still a surface.
    const dim = compose(t, { capabilities: { surfaces: true, contours: true, lightSpill: false } });
    dim.draw(known(dim.media, everything()));
    assert.equal(dim.engine.kinds.flat().filter(kind => kind === SURFACE).length, 2);
    assert.deepEqual([...dim.reduced], [lighting]);
    // And with everything there, nobody has to say anything.
    const full = compose(t);
    full.draw(known(full.media, everything()));
    assert.deepEqual([...full.reduced], []);
    assert.equal(full.engine.kinds.flat().filter(kind => kind === SURFACE).length, 6);
});

test("a 2D canvas follows the path of a contour, and names what it leaves out", async t => {
    const visible = browser(t), reduced = [];
    const renderer = await createRenderer(visible, { forceBackend: "canvas", onReduced: message => reduced.push(message) });
    assert.equal(renderer.kind, "canvas2d");
    const frame = new Frame().clear().contour()
        .contourClip({ rect: [100, 100, 48, 60] }).shape({ rect: [100, 100, 48, 60], fill: solid(1, 0, 0) }).pop()
        .surface({ rect: [200, 100, 48, 60], contour: {}, fill: null, material: mat(), spills: [spill()] })
        .surface({ rect: [300, 100, 48, 60], contour: {}, fill: WHITE }).done();
    // Nothing there wants distances.
    assert.equal(renderer.prepareContours(frame, NOTHING, 1, assert.fail), false);
    renderer.draw(frame, NOTHING, NOTHING, 1);
    const { calls } = visible.context, names = calls.map(c => c[0]);
    assert.ok(names.includes("clip"));
    // Twice as large as the view box, for the clip and for the surface that is painted. Another has no paint.
    assert.deepEqual(calls.filter(([name]) => name === "moveTo"), [["moveTo", 124, 100], ["moveTo", 324, 100]]);
    assert.equal(reduced.length, 1);
    renderer.destroy();
});

// ---- the WebGPU engine ----

/** Everything at once, with a light that moves. */
function proof(x) {
    const light = LIGHT.with(0, x), f = new Frame().clear().contour().shape({ rect: [0, 0, 800, 600], fill: solid(0.5, 0.2, 0.2) });
    f.surface(lens(40, 40, { shadows: [SHADOW], spills: [spill().with(0, x)], lights: [light] }));
    f.surface({ rect: [150, 40, 120, 60], radii: [12, 12, 12, 12], fill: WHITE, material: mat(9, 10, 24, 0.6),
        lights: [light], spills: [spill().with(0, x)] });
    for (let i = 0; i < 3; i++) f.surface({ rect: [300 + 60 * i, 40, 48, 60], contour: {}, material: mat(), glass: {},
        medium: { plane: [0, 0, 1, 8 * i] }, lights: [light], strokes: [{ width: 1 }] });
    f.contourClip({ rect: [500, 40, 48, 60] }).shape({ rect: [500, 40, 48, 60], fill: WHITE }).pop();
    return f.layer({ opacity: 0.5 }).surface({ rect: [40, 200, 90, 40], fill: WHITE, spills: [spill(30, 1).with(0, x)] }).popLayer();
}

test("WebGPU passes the liquid branch flags uniformly to every fragment of each face", async t => {
    const gpu = fakeGpu(t), renderer = await createRenderer(browser(t, gpu)), [device] = gpu.devices;
    const medium = { plane: [2, 0, 1, 15] };
    for (const wet of [true, false]) {
        const start = device.calls.length;
        const frame = new Frame().clear().contour()
            .surface(lens(40, 40, { contour: {}, medium: wet ? medium : null }))
            .surface(lens(200, 40, { contour: {}, medium: wet ? null : medium })).done();
        renderer.prepareContours(frame, NOTHING, 1, atlas);
        renderer.draw(frame, NOTHING, NOTHING, 1);
        const calls = device.calls.slice(start);
        const uniforms = calls.findLast(c => c.op === "writeBuffer" && (c.buffer.usage & GPUBufferUsage.UNIFORM));
        // Place.hollow.w controls whether the shader evaluates quad derivatives.
        const flags = calls.filter(c => c.op === "face").map(c => uniforms.data[c.offset + 19]);
        assert.deepEqual(flags, wet ? [7, 3] : [3, 7]);
    }
    renderer.destroy();
});

test("surface shadows blend on the sRGB page or over a cropped premultiplied layer", async t => {
    const gpu = fakeGpu(t), renderer = await createRenderer(browser(t, gpu)), [device] = gpu.devices;
    const box = { rect: [100, 100, 60, 40], geometry: 1, material: mat(), fill: solid(1, 1, 1, 0.5), shadows: [SHADOW] };
    renderer.draw(new Frame().clear().surface(box).layer().surface(box).popLayer().done(), NOTHING, NOTHING, 1);
    const page = device.calls.find(c => c.op === "fs_shadow");
    assert.equal(page.format, "rgba8unorm-srgb");
    assert.equal(page.blend.color.dstFactor, "one-minus-src-alpha");
    assert.equal(device.count("save"), 1);
    const { origin, size } = device.calls.find(c => c.op === "save");
    assert.ok(origin.every(v => v > 0) && size.every(v => v < 150));
    const layer = device.calls.find(c => c.op === "fs_shadow_layer");
    assert.equal(layer.format, "rgba8unorm");
    assert.equal(layer.blend, undefined);
    renderer.destroy();
});

test("WebGPU draws warm surfaces with one submit, and makes and copies nothing for them", async t => {
    const gpu = fakeGpu(t), renderer = await createRenderer(browser(t, gpu)), [device] = gpu.devices;
    const draw = x => {
        const words = proof(x).done();
        renderer.prepareContours(words, NOTHING, 1, atlas);
        renderer.draw(words, NOTHING, NOTHING, 1);
    };
    for (let i = 0; i < 6; i++) draw(i);
    const before = device.calls.length, frames = 10, first = device.entries.length;
    for (let i = 0; i < frames; i++) draw(50 + 7 * i);
    const warm = device.calls.slice(before), count = (...ops) => warm.filter(c => ops.includes(c.op)).length;
    assert.deepEqual([count("encoder"), count("submit")], [frames, frames]);
    assert.equal(count("createTexture", "createBuffer", "createBindGroup"), 0);
    assert.equal(count("copy", "writeTexture"), 0);
    assert.equal(count("writeBuffer") / frames, 3);
    const entries = device.entries.slice(first).slice(0, (device.entries.length - first) / frames).map(names => names.join(" "));
    // Light adds up in a pass that sees the page decoded, between the picture for the glass and its face.
    const lit = entries.indexOf("fs_spill fs_spill");
    assert.equal(entries[lit - 1], "fs_look");
    assert.match(entries[lit + 1], /^fs_main fs_face fs_face$/);
    // The drops bend into each other, so each looks at what the last one left.
    assert.equal(entries.filter(names => names.startsWith("fs_face fs_stroke")).length, 3);
    // The light of the layer comes after its colors.
    assert.equal(entries.at(-2), "fs_emit");
    renderer.destroy();
});

test("one surface at a time goes through the calls that both drivers share", async t => {
    const gpu = fakeGpu(t), visible = browser(t, gpu), found = await openWebGpu(document.createElement("canvas"));
    const engine = found.resident(visible), [device] = gpu.devices;
    const { rgba, width, height, ...meta } = atlas({ viewBox: [0, 0, 24, 30] }, 4, 8), viewBox = [0, 0, 24, 30];
    const first = engine.uploadContour(5n, 1n, rgba, width, height, viewBox, meta);
    assert.deepEqual([first.revision, first.scale, first.uv.length], [1n, 4, 4]);
    // The same distances again cost nothing, and those that do not add up are not taken.
    const sent = () => device.count("writeTexture"), once = sent();
    assert.equal(engine.uploadContour(5n, 1n, rgba, width, height, viewBox, meta), first);
    assert.equal(sent(), once);
    assert.throws(() => engine.uploadContour(6n, 1n, rgba, width + 1, height, viewBox, meta), RangeError);

    const outline = { radii: [0, 0, 0, 0], exps: [2, 2, 2, 2], rotation: 0 }, contour = { id: 5n, revision: 1n };
    const record = { ...outline, rect: [100, 100, 48, 60], geometry: 2, contour, flags: 3, fill: null,
        strokes: [{ width: 1, offset: 0, edges: 15, paint: WHITE }],
        shadows: [SHADOW], lights: [LIGHT], spills: [{ slots: spill(), paint: WHITE }], material: mat(), medium: null,
        glass: { behind: 0, sigma: 0, scale: 1, translate: [0, 0], thickness: 24, index: 1.5, dispersion: 0, programs: 0,
            displacement: { amplitude: 0, width: 1, power: 1, kind: 0 }, kernel: { kind: 0, strength: 0 }, transmission: [1, 1, 1, 8] } };
    const source = document.createElement("canvas"), drawn = () => {
        const from = device.entries.length;
        engine.drawSurface(record, source, { x: 80, y: 80, width: 96, height: 96 }, 800, 600, 1);
        return device.entries.slice(from).flat().filter(name => /^fs_(spill|shadow|face|stroke)/.test(name));
    };
    // On a canvas with holes the light is apart from the colors, and what is drawn later dims it there too.
    const all = ["fs_shadow_layer", "fs_face", "fs_stroke", "fs_spill", "fs_shadow", "fs_face_light", "fs_stroke"];
    assert.deepEqual(drawn(), all);
    assert.equal(device.calls.filter(c => c.op === "copy").at(-1).source, source);
    engine.pushContourClip({ ...outline, rect: [0, 0, 48, 60], contour, inverted: 1 });
    assert.deepEqual(drawn(), all);
    // A clip to something that is not there anymore shows nothing, rather than everything.
    engine.pushContourClip({ ...outline, rect: [0, 0, 48, 60], contour: { id: 5n, revision: 2n }, inverted: 0 });
    assert.deepEqual(drawn(), []);
    engine.popClip();
    engine.popClip();
    assert.deepEqual(drawn(), all);
    engine.releaseContour(5n);
    engine.dispose();
});

test("the surface shader keeps the numbers of the contract", () => {
    const code = RESIDENT_WGSL.surface;
    for (const entry of ["fs_spill", "fs_shadow", "fs_face", "fs_stroke"]) assert.match(code, new RegExp(`fn ${entry}\\(`));
    for (const [name, slot] of Object.entries(SURFACE_SLOT)) assert.match(code, new RegExp(`const S_${name} = ${slot};`), name);
    // Every kind of program can be cut by a contour.
    for (const name of ["plain", "painted", "lens", "wall", "surface"]) assert.match(RESIDENT_WGSL[name], /fn contour_field\(/, name);
});

// ---- the module ----

test("the proof of materials builds its drop once, whatever moves over it", { skip }, async t => {
    const { instance } = await WebAssembly.instantiate(await readFile(wasm)), app = new MosaicModule(instance.exports);
    app.open(800, 500, "material");
    t.after(() => app.close());
    const gpu = fakeGpu(t), canvas = Object.assign(browser(t, gpu), { width: 800, height: 500 }), reduced = [];
    const renderer = await createRenderer(canvas, { forceBackend: "webgpu", onReduced: message => reduced.push(message) });
    const [device] = gpu.devices;
    let builds = 0;
    const build = (...upload) => {
        builds++;
        return app.contourAtlas(...upload);
    };
    const draw = () => {
        const meta = app.tick(0);
        let frame = app.frame(meta);
        // The module may move its memory while it builds, so the frame has to be looked up again.
        if (renderer.prepareContours(frame.words, frame.pool, 1, build)) frame = app.frame(meta);
        renderer.draw(frame.words, frame.pool, frame.pixels, 1);
        app.call("commit_frame");
    };
    draw();
    const from = device.entries.length;
    for (let i = 1; i < 12; i++) {
        app.call("set_time", i / 10);
        draw();
    }
    assert.equal(builds, 1);
    assert.equal(renderer.stats.contours, 1);
    assert.deepEqual(reduced, []);
    const names = device.entries.slice(from).flat();
    for (const entry of ["fs_spill", "fs_face"]) assert.ok(names.includes(entry), entry);
    // A replay after `reset_quad_batches` brings the upload again, but the distances are here.
    app.call("reset_quad_batches");
    draw();
    assert.deepEqual([builds, renderer.stats.contours], [1, 1]);
    renderer.destroy();
});
