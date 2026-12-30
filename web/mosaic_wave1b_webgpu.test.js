// node --test web/mosaic_wave1b_webgpu.test.js, with MOSAIC_WASM as in mosaic_host.test.mjs.
// The WebGPU driver, the choice of drivers, and what the host does for the module. A recording
// device stands in for the GPU, so what the shaders draw has to be looked at in a browser.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { checkBackend } from "./mosaic_gpu_contract.js";
import { MosaicModule, drainEffects, mountMosaicHost } from "./mosaic_host.js";
import { backdropCrop, createRenderer, paintQuadBatch } from "./mosaic_renderer.js";
import {
    BACKDROP, COPY_TEXT, DRAW_QUAD_BATCH, OPEN_URL, RELEASE_QUAD_BATCH, TEXT_MASK, UPLOAD_QUAD_BATCH,
} from "./mosaic_stream.js";
import { fontGate, rasterTextMask } from "./mosaic_text.js";
import {
    GLASS_FLOATS, GLASS_WGSL, QUAD_BATCH_WGSL, QUAD_DRAW_FLOATS, alignCrop, initWebGpu, packBackdrop, packQuadDraw,
} from "./mosaic_web.js";
import { openPage } from "./test_page.mjs";

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
const skip = existsSync(wasm) ? false : "build/mosaic_web.wasm is missing, run just build-wasm";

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

/** Puts a `navigator.gpu` in place that keeps what its devices are told. */
function fakeGpu(t, { adapter = true, failPipelines = false } = {}) {
    const devices = [];
    function makeDevice() {
        const calls = [], buffers = [], textures = [], shaders = [];
        let lose;
        const device = {
            calls, buffers, textures, shaders, lost: new Promise(ok => { lose = ok; }),
            fail: () => lose({ reason: "unknown" }),
            createBuffer({ size, usage }) {
                const buffer = { size, usage, destroyed: false, destroy() { this.destroyed = true; } };
                buffers.push(buffer);
                return buffer;
            },
            createTexture({ size: [width, height], format }) {
                const texture = { width, height, format, destroyed: false, destroy() { this.destroyed = true; }, createView: () => ({ texture }) };
                textures.push(texture);
                return texture;
            },
            createShaderModule({ code }) { shaders.push(code); return { code }; },
            createRenderPipeline: made => ({ ...made, getBindGroupLayout: () => ({}) }),
            createBindGroupLayout: made => made, createPipelineLayout: made => made,
            createBindGroup: made => made, createSampler: () => ({}),
            pushErrorScope() {}, popErrorScope: async () => failPipelines ? { message: "refused" } : null,
            createCommandEncoder: () => ({
                beginRenderPass() {
                    const pass = { op: "pass", draws: [] };
                    let current = {};
                    calls.push(pass);
                    return {
                        setPipeline(p) { current = { entry: p.vertex.entryPoint }; },
                        setBindGroup() {}, setScissorRect(...extent) { pass.extent = extent.slice(2); },
                        setVertexBuffer(_, buffer) { current.buffer = buffer; },
                        draw(vertices, instances) { pass.draws.push({ ...current, vertices, instances }); },
                        end() {},
                    };
                },
                finish() {},
            }),
            queue: {
                writeBuffer(buffer, at, data, from = 0, count = data.length) {
                    calls.push({ op: "write", buffer, data: Array.from(data.subarray(from, from + count)) });
                },
                copyExternalImageToTexture({ origin }, { texture }, size) { calls.push({ op: "copy", origin, size, texture }); },
                submit() {},
            },
            destroy() { device.destroyed = true; lose({ reason: "destroyed" }); },
        };
        devices.push(device);
        return device;
    }
    setGlobals(t, {
        GPUBufferUsage: { COPY_DST: 1, UNIFORM: 2, STORAGE: 4, VERTEX: 8 },
        GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
        navigator: { gpu: {
            getPreferredCanvasFormat: () => "rgba8unorm",
            requestAdapter: async () => adapter ? { requestDevice: async () => makeDevice() } : null,
        } },
    });
    return devices;
}

function gpuCanvas() {
    const target = { width: 1, height: 1 };
    const context = { configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) };
    return Object.assign(target, { getContext: kind => kind === "webgpu" ? context : null });
}

const take = (calls, op) => calls.filter(c => c.op === op);

const lens = {
    rect: [300, 150, 200, 200], radii: [100, 100, 100, 100], exps: [2, 2, 2, 2], rotation: 0, behind: 0, sigma: 0,
    scale: 1.25, translate: [0, 0], bezel: 57, thickness: 80, index: 1.5, dispersion: 0, profile: 4,
    displacement: { amplitude: 0, width: 0, power: 1, kind: 0 }, kernel: { kind: 0, strength: 0 }, programs: 0,
    gloss: 0.5, lights: [], easePx: 0, tint: [0, 0, 0, 0], border: null,
};
const wall = {
    op: DRAW_QUAD_BATCH, id: 5n, revision: 1n, bounds: [0, 0, 100, 50], origin: [4, 6], lightPos: [10, 12],
    lightColor: [1, 0.9, 0.8, 1], groutColor: [0.1, 0.2, 0.3, 1], lightHeight: 160, ambient: 0.35, time: 2, progress: 1,
    bevel: 1.5, gloss: 0.5, shadowOffset: [1, 2], bloom: 0.25,
};

test("a softened rim reaches the shader apart from the path without it", () => {
    const hard = packBackdrop(lens, 800, 500, 2), soft = packBackdrop({ ...lens, easePx: 2.4 }, 800, 500, 2);
    assert.equal(hard.length, GLASS_FLOATS);
    assert.deepEqual(Array.from(hard.slice(32, 36)), [800, 500, 0, 0]);
    assert.equal(soft[34], Math.fround(2.4));
    assert.deepEqual(hard.filter((v, i) => v !== soft[i]).length, 1);
    for (const easePx of [undefined, -1, NaN]) assert.equal(packBackdrop({ ...lens, easePx }, 1, 1, 1)[34], 0);

    // Depth, bezel and outer fade each keep their old form unless the rim is softened.
    assert.match(GLASS_WGSL, /let eased = ease > 0\.0;/);
    assert.match(GLASS_WGSL, /select\(-d, length\(vec2f\(d, ease\)\), eased\) \/ bz/);
    assert.match(GLASS_WGSL, /select\(params\.refraction\.x, min\(params\.refraction\.x, min\(half\.x, half\.y\)\), eased\)/);
    assert.match(GLASS_WGSL, /select\(smoothstep\(0\.0, aa, -d\), 1\.0, eased\) \* smoothstep\(0\.0, aa, d \+ bezel\)/);
    assert.match(GLASS_WGSL, /let mask = clamp\(0\.5 - d \/ aa, 0\.0, 1\.0\);/);
});

test("glass looks at the part of its source that it can bend, move or blur into view", () => {
    const at = (s, dpr = 1) => backdropCrop({ ...lens, ...s }, 800 * dpr, 500 * dpr, dpr);
    // The dome bends inward by up to 80 * sqrt(1.5^2 - 1) = 89.4, more than the 80 of the magnified half.
    assert.deepEqual(at({}), { x: 304, y: 152, width: 192, height: 192 });
    // Bends that go outward add up instead.
    assert.deepEqual(at({ profile: 5 }), { x: 224, y: 72, width: 352, height: 352 });
    assert.deepEqual(at({ bezel: 0 }), { x: 312, y: 160, width: 176, height: 176 });
    const covers = (big, small) => big.x <= small.x && big.y <= small.y &&
        big.x + big.width >= small.x + small.width && big.y + big.height >= small.y + small.height;
    for (const wider of [{ sigma: 20 }, { scale: 0.5 }, { dispersion: 1 }, { rect: [280, 130, 240, 240] },
        { displacement: { ...lens.displacement, amplitude: 30, kind: 2 } }, { kernel: { kind: 1, strength: 12 } }]) {
        assert.ok(covers(at(wider), at({})) && at(wider).width > at({}).width, JSON.stringify(wider));
    }
    assert.ok(at({ sigma: 20 }).width >= 192 + 2 * 3 * 20);
    // A turned bar is as tall as it was wide, and a moved view is undone by its scale.
    const bar = { rect: [300, 230, 200, 40], bezel: 0, scale: 1, rotation: Math.PI / 2 };
    assert.ok(at(bar).height >= 200 && at(bar).width < 64);
    assert.ok(at({ translate: [100, 0] }).x <= 304 - 80 && at({ translate: [100, 0] }).x > 304 - 96);
    for (const dpr of [1.25, 1.5, 2]) {
        const crop = at({}, dpr);
        assert.ok([crop.x, crop.y].every(v => v % 8 === 0) && crop.width < 800 * dpr / 2, `${dpr}`);
    }
    assert.deepEqual(at({ rotation: NaN }), { x: 0, y: 0, width: 800, height: 500 });
});

test("crops keep to whole blocks and to the source, and hold its edge when past it", () => {
    assert.deepEqual(alignCrop({ x: 9, y: 15.5, width: 8, height: 1 }, 100, 90), { x: 8, y: 8, width: 16, height: 16 });
    assert.deepEqual(alignCrop({ x: -50, y: 80, width: 500, height: 50 }, 100, 90), { x: 0, y: 80, width: 100, height: 10 });
    assert.deepEqual(alignCrop({ x: -50, y: 300, width: 20, height: 20 }, 100, 90), { x: 0, y: 88, width: 8, height: 2 });
    assert.deepEqual(alignCrop({ x: 0, y: 0, width: 1, height: 1 }, 1, 1), { x: 0, y: 0, width: 1, height: 1 });
});

test("the WebGPU driver uploads and filters only the crop, once for each picture", async t => {
    const devices = fakeGpu(t), backend = checkBackend(await initWebGpu(gpuCanvas()));
    const [device] = devices, { calls } = device;
    assert.equal(backend.kind, "webgpu");
    assert.deepEqual(backend.capabilities, { surfaces: false, contours: false, lightSpill: false, quadBatches: true, easedRim: true, croppedBackdrops: true });
    backend.resize(800, 500, 1);
    const draw = (crop, s = {}) => {
        calls.length = 0;
        backend.drawBackdrop({ ...lens, ...s }, {}, crop, 800, 500, 1);
        return take(calls, "pass").length;
    };
    const crop = { x: 301, y: 152, width: 190, height: 192, stamp: 1 };
    assert.equal(draw(crop), 2);
    const [copy] = take(calls, "copy");
    assert.deepEqual([copy.origin, copy.size], [[296, 152], [200, 192]]);
    assert.ok(copy.texture.width < 300 && copy.texture.height < 300);
    assert.deepEqual(take(calls, "pass")[0].extent, [200, 192]);
    assert.deepEqual(take(calls, "write").at(-1).data, [296, 152, 200, 192]);
    // The same picture is there already, also for a smaller part of it.
    assert.equal(draw(crop), 1);
    assert.equal(draw({ x: 320, y: 160, width: 50, height: 50, stamp: 1 }), 1);
    assert.equal(take(calls, "copy").length, 0);
    assert.equal(draw(crop, { sigma: 10 }), 4);
    assert.deepEqual(take(calls, "pass")[1].extent, [100, 96]);
    assert.equal(take(calls, "copy").length, 0);
    // Another part, another picture or another size are not.
    draw({ ...crop, x: 100 });
    assert.deepEqual(take(calls, "copy")[0].origin, [96, 152]);
    draw({ ...crop, x: 100, stamp: 2 });
    assert.equal(take(calls, "copy").length, 1);
    const old = device.textures.slice();
    backend.resize(800, 500, 1);
    assert.ok(!old.at(-1).destroyed);
    backend.resize(400, 300, 1);
    assert.ok(old.every(texture => texture.destroyed));
    draw({ ...crop, stamp: 2 });
    assert.equal(take(calls, "copy").length, 1);
});

test("quad batches upload once for each revision, and stale ones are not drawn", async t => {
    const devices = fakeGpu(t), gpu = await initWebGpu(gpuCanvas()), { calls, buffers } = devices[0];
    gpu.resize(200, 100, 2);
    const instances = Float32Array.from({ length: 48 }, (_, i) => i), id = 0xfedcba9876543210n;
    const uploads = () => take(calls, "write").filter(c => c.buffer.usage & 8);
    const drawn = (cmd = {}) => {
        calls.length = 0;
        gpu.drawQuadBatch({ ...wall, id, ...cmd }, 100, 50, 2);
        const passes = take(calls, "pass");
        assert.equal(passes.length, 1);
        return passes[0].draws;
    };
    gpu.uploadQuadBatch(id, 1n, instances, 3);
    assert.deepEqual(uploads().map(c => [c.buffer.size, c.data]), [[192, Array.from(instances)]]);
    const first = uploads()[0].buffer;
    gpu.uploadQuadBatch(id, 1n, instances, 3);
    assert.equal(uploads().length, 1);

    const steps = drawn();
    assert.deepEqual(steps.map(d => [d.entry, d.instances, d.buffer === first]),
        [["vs_ground", 1, false], ["vs_shadow", 3, true], ["vs_quad", 3, true], ["vs_halo", 3, true]]);
    assert.deepEqual(take(calls, "write")[0].data, Array.from(packQuadDraw({ ...wall, id }, 100, 50, 2)));
    assert.deepEqual(drawn({ groutColor: [1, 1, 1, 0], shadowOffset: [0, 0], bloom: 0 }).map(d => d.entry), ["vs_quad"]);
    // The pass still clears what the canvas showed before.
    assert.deepEqual(drawn({ revision: 2n }), []);
    assert.deepEqual(drawn({ id: 1n }), []);

    gpu.uploadQuadBatch(id, 2n, instances, 2);
    assert.ok(first.destroyed);
    assert.deepEqual(drawn(), []);
    assert.equal(drawn({ revision: 2n }).at(-1).instances, 2);
    const second = buffers.at(-1);
    gpu.releaseQuadBatch(id);
    gpu.releaseQuadBatch(id);
    assert.ok(second.destroyed);
    assert.deepEqual(drawn({ revision: 2n }), []);
    gpu.uploadQuadBatch(id, 3n, new Float32Array(), 0);
    assert.deepEqual(drawn({ revision: 3n }).map(d => d.entry), ["vs_ground"]);
});

test("the quad uniforms and attributes follow the ABI", () => {
    assert.deepEqual(Array.from(packQuadDraw(wall, 400, 300, 2)), Array.from(new Float32Array([
        0, 0, 100, 50, 4, 6, 10, 12, 1, 0.9, 0.8, 1, 0.1, 0.2, 0.3, 1, 160, 0.35, 2, 1, 1.5, 0.5, 1, 2, 0.25, 2, 400, 300])));
    assert.equal(packQuadDraw(wall, 1, 1, 1).length, QUAD_DRAW_FLOATS);
    for (const entry of ["ground", "shadow", "quad", "halo"]) {
        assert.match(QUAD_BATCH_WGSL, new RegExp(`fn vs_${entry}\\(`));
        assert.match(QUAD_BATCH_WGSL, new RegExp(`fn fs_${entry}\\(`));
    }
});

test("without an API, an adapter or its pipelines there is no WebGPU driver", async t => {
    setGlobals(t, { navigator: {} });
    assert.equal(await initWebGpu(gpuCanvas()), null);
    fakeGpu(t, { adapter: false });
    assert.equal(await initWebGpu(gpuCanvas()), null);
    const devices = fakeGpu(t, { failPipelines: true });
    assert.equal(await initWebGpu(gpuCanvas()), null);
    assert.ok(devices[0].destroyed);
});

test("the driver reports a loss once, and not one that it was asked for", async t => {
    const devices = fakeGpu(t);
    let losses = 0;
    const a = await initWebGpu(gpuCanvas(), () => losses++);
    assert.equal(a.isLost(), false);
    devices[0].fail();
    await new Promise(setImmediate);
    assert.deepEqual([a.isLost(), losses], [true, 1]);
    const b = await initWebGpu(gpuCanvas(), () => losses++);
    b.dispose();
    await new Promise(setImmediate);
    assert.deepEqual([b.isLost(), losses], [true, 1]);
});

/** A page of canvases that record what is drawn on them, and give WebGPU contexts out. */
function fakeCanvases(t) {
    const make = () => {
        const calls = [], canvas = { ...gpuCanvas(), calls };
        const props = { canvas };
        const context = new Proxy(props, {
            get: (_, name) => name in props ? props[name] : (...args) => { calls.push([name, ...args, props.fillStyle]); return {}; },
            set(_, name, value) { props[name] = value; return true; },
        });
        const webgpu = canvas.getContext("webgpu");
        canvas.getContext = kind => {
            canvas.kinds = [...canvas.kinds ?? [], kind];
            return kind === "2d" ? context : kind === "webgpu" ? webgpu : null;
        };
        return canvas;
    };
    const made = [];
    setGlobals(t, { document: { createElement() { made.push(make()); return made.at(-1); } } });
    return { canvas: Object.assign(make(), { width: 800, height: 500 }), made };
}

const limbs = id => [0n, 16n, 32n, 48n].map(shift => Number(id >> shift & 0xffffn));
const record = (op, ...words) => [op, words.length + 3, 0, ...words];
const tile = [1, 1, 9, 1, 9, 9, 1, 9, 0.2, -0.1, 0.5, 0, 0.6, 0.1, 0.1, 1];
const uploadRecord = (id, revision) => record(UPLOAD_QUAD_BATCH, ...limbs(id), ...limbs(revision), 1, 0, ...tile);
const drawRecord = (id, revision) => record(DRAW_QUAD_BATCH, ...limbs(id), ...limbs(revision), 0, 0, 800, 500, 0, 0, 50, 50,
    1, 1, 1, 1, 0, 0, 0, 0, 160, 0.35, 0, 1, 1, 0.5, 1, 2, 0);
const releaseRecord = id => record(RELEASE_QUAD_BATCH, ...limbs(id));
const show = (renderer, ...records) => renderer.draw(new Float32Array(records.flat()), new Uint8Array(), new Uint8Array(), 1);

test("forceBackend picks the driver, and whatever is missing leaves the canvas", async t => {
    const devices = fakeGpu(t), { canvas, made } = fakeCanvases(t), reduced = [];
    const make = options => createRenderer(canvas, { onReduced: text => reduced.push(text), ...options });
    assert.equal((await make({})).kind, "webgpu");
    assert.equal((await make({ forceBackend: "webgpu" })).kind, "webgpu");
    assert.equal(devices.length, 2);
    made.length = 0;
    assert.equal((await make({ forceBackend: "canvas" })).kind, "canvas2d");
    assert.equal(made.length, 0);
    let asked = 0;
    assert.equal((await make({ forceBackend: "canvas", initGpu() { asked++; } })).kind, "canvas2d");
    assert.equal(asked, 0);
    assert.deepEqual(reduced, []);
    // These canvases have no WebGL 2, and mosaic_webgl.js may not even be served.
    assert.equal((await make({ forceBackend: "webgl2" })).kind, "canvas2d");
    assert.match(reduced.join(), /webgl2 renderer is not available/);
    assert.equal(devices.length, 2);
    await assert.rejects(make({ forceBackend: "metal" }), /Unknown Mosaic backend metal/);
});

test("every driver gets a canvas of its own, and a failing one gives way", async t => {
    fakeGpu(t, { failPipelines: true });
    const { canvas, made } = fakeCanvases(t), warnings = [];
    t.mock.method(console, "warn", text => warnings.push(text));
    const renderer = await createRenderer(canvas);
    assert.equal(renderer.kind, "canvas2d");
    assert.equal(made.length, 2);
    assert.deepEqual(made[0].kinds, ["webgpu"]);
    assert.ok(!made[1].kinds?.includes("webgpu"));
    assert.deepEqual(warnings, []);
    const failed = await createRenderer(canvas, { async initGpu() { throw new Error("no luck"); } });
    assert.equal(failed.kind, "canvas2d");
    assert.match(warnings.join(), /no luck/);
});

test("a lost device is replaced, and gets the batches that are replayed", async t => {
    const devices = fakeGpu(t), { canvas } = fakeCanvases(t);
    let restored = 0;
    const renderer = await createRenderer(canvas, { onRestore: () => restored++ });
    const drawn = device => take(device.calls, "pass").flatMap(p => p.draws).filter(d => d.entry === "vs_quad").length;
    show(renderer, uploadRecord(9n, 1n), drawRecord(9n, 1n));
    assert.equal(drawn(devices[0]), 1);
    devices[0].fail();
    await new Promise(setImmediate);
    assert.deepEqual([devices.length, restored, renderer.kind, devices[0].destroyed], [2, 1, "webgpu", true]);
    show(renderer, drawRecord(9n, 1n));
    assert.equal(drawn(devices[1]), 0);
    show(renderer, uploadRecord(9n, 1n), drawRecord(9n, 1n));
    assert.equal(drawn(devices[1]), 1);
    renderer.destroy();
    await new Promise(setImmediate);
    assert.deepEqual([devices.length, restored], [2, 1]);
});

test("drivers from elsewhere only get crops when they ask for them", async t => {
    const { canvas } = fakeCanvases(t), crops = [];
    const words = record(BACKDROP, 300, 150, 200, 200, 100, 100, 100, 100, 2, 2, 2, 2, 0, 0, 0, 1.25, 0, 0, 57, 80, 1.5, 0, 4,
        0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 2.4);
    for (const croppedBackdrops of [undefined, true]) {
        const renderer = await createRenderer(canvas, { initGpu: async () => ({
            kind: "webgl2", capabilities: { quadBatches: true, easedRim: true, croppedBackdrops },
            resize() {}, drawBoxes() {}, uploadQuadBatch() {}, drawQuadBatch() {}, releaseQuadBatch() {},
            drawBackdrop(cmd, source, { stamp, ...crop }) { crops.push([cmd.easePx, crop]); },
            isLost: () => false, dispose() {},
        }) });
        show(renderer, words);
        // One that is off the canvas is not drawn at all.
        words[3] = 900;
        show(renderer, words);
        words[3] = 300;
    }
    assert.deepEqual(crops, [
        [Math.fround(2.4), { x: 0, y: 0, width: 800, height: 500 }],
        [Math.fround(2.4), { x: 304, y: 152, width: 192, height: 192 }],
    ]);
});

test("without a GPU the canvas keeps the batches and draws lit tiles", async t => {
    const { canvas } = fakeCanvases(t), reduced = [];
    const renderer = await createRenderer(canvas, { forceBackend: "canvas", onReduced: text => reduced.push(text) });
    const fills = () => canvas.calls.splice(0).filter(c => c[0] === "fill").map(c => c.at(-1));
    show(renderer, uploadRecord(3n, 1n), drawRecord(3n, 1n));
    const [shadow, face, ...rest] = fills();
    assert.equal(rest.length, 0);
    assert.match(shadow, /^rgba\(0,0,0,0\.5\)$/);
    const [r, g, , a] = face.match(/[\d.]+/g).map(Number);
    assert.ok(r > g && g > 0 && a === 1, face);
    show(renderer, drawRecord(3n, 1n));
    assert.equal(fills().length, 2, "a retained batch is drawn again without an upload");
    show(renderer, drawRecord(3n, 2n));
    assert.equal(fills().length, 0);
    show(renderer, releaseRecord(3n), drawRecord(3n, 1n));
    assert.equal(fills().length, 0);
    assert.deepEqual(reduced, ["Without WebGPU or WebGL 2, lit tiles are flat."]);

    const ctx = canvas.getContext("2d"), draw = cmd => {
        paintQuadBatch(ctx, { ...wall, groutColor: [0, 0, 0, 0], shadowOffset: [0, 0], ...cmd }, new Float32Array(tile), 1);
        return fills();
    };
    assert.equal(draw({ progress: 0 }).length, 0);
    assert.equal(draw({ origin: [300, 0] }).length, 0);
    const level = ([color]) => Number(color.match(/[\d.]+/)[0]);
    assert.ok(level(draw({ lightPos: [5, 5] })) > level(draw({ lightPos: [900, 5] })));
});

test("text masks center ink without enlarging it and return actual coverage bounds", t => {
    const data = new Uint8ClampedArray(4 * 6 * 4), ink = [[2, 1, 40], [4, 1, 255], [3, 2, 7]];
    for (const [x, y, alpha] of ink) data[4 * (6 * y + x) + 3] = alpha;
    const drawn = [], ctx = {
        measureText: () => ({ actualBoundingBoxLeft: 1, actualBoundingBoxRight: 2,
            actualBoundingBoxAscent: 2, actualBoundingBoxDescent: 0 }),
        setTransform: (...args) => drawn.push(args),
        fillText: (...args) => drawn.push(args), getImageData: () => ({ data }),
    };
    const canvas = { getContext: () => ctx };
    setGlobals(t, { document: { createElement: () => canvas } });
    const mask = rasterTextMask({ text: "Aa", fontFamily: "Young Serif, serif", fontWeight: 400, fontSize: 40, width: 6, height: 4 });
    assert.equal(ctx.font, '400 40px "Young Serif", serif');
    assert.deepEqual(drawn, [[1, 0, 0, 1, 2, 1], ["Aa", 1, 2]]);
    assert.deepEqual([canvas.width, canvas.height], [6, 4]);
    assert.ok(mask.alpha instanceof Uint8Array && mask.alpha.length === 24);
    for (const [x, y, alpha] of ink) assert.equal(mask.alpha[6 * y + x], alpha);
    assert.deepEqual([mask.inkX, mask.inkY, mask.inkW, mask.inkH], [2, 1, 3, 2]);
    assert.deepEqual(mask.ink, [2, 1, 3, 2]);
    for (const [width, height] of [[0, 4], [1.5, 4], [16385, 1], [16384, 1025]])
        assert.throws(() => rasterTextMask({ text: "", fontFamily: "serif", fontWeight: 400, fontSize: 1, width, height }), RangeError);
});

test("oversized masks fit both axes uniformly and blank text has no ink", () => {
    const calls = [], ctx = {
        measureText: text => text.trim()
            ? { actualBoundingBoxLeft: -1, actualBoundingBoxRight: 17, actualBoundingBoxAscent: 6, actualBoundingBoxDescent: 2 }
            : { actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 },
        setTransform: (...args) => calls.push(args), fillText: (...args) => calls.push(args),
        getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    };
    const mask = (text, width, height) => rasterTextMask({ text, width, height,
        fontFamily: "serif", fontWeight: 400, fontSize: 10 }, { getContext: () => ctx });
    mask("Ag", 8, 10);
    mask("Ag", 12, 2);
    assert.deepEqual(mask(" ", 8, 8).ink, [0, 0, 0, 0]);
    assert.deepEqual(calls, [[.5, 0, 0, .5, 0, 3], ["Ag", -1, 6], [.25, 0, 0, .25, 4, 0], ["Ag", -1, 6]]);
});

test("a mask waits for its font, also for one that never comes", async () => {
    const asked = [];
    let retries = 0, settle;
    const fonts = { check: () => false, load(...args) { asked.push(args); return new Promise((_, no) => { settle = no; }); } };
    const ready = fontGate(fonts, () => retries++), request = { text: "A", font: { family: "Late", size: 9, weight: 400, italic: 0 } };
    assert.deepEqual([ready(request), ready(request)], [false, false]);
    assert.deepEqual(asked, [['400 9px "Late"', "A"]]);
    settle(new Error("404"));
    await new Promise(setImmediate);
    assert.deepEqual([ready(request), retries, asked.length], [true, 1, 1]);
    assert.ok(fontGate(undefined, () => {})(request));
});

/** Memory and exports of a module that has one mask to ask for. */
function maskModule(taken) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    let next = 1024;
    const pool = new TextEncoder().encode("serifA");
    const words = record(TEXT_MASK, 7, 0, 0, 0, 3, 0, 2, 0, 20, 400, 0, 0, 0, 0, 5, 0, 5, 0, 1, 0);
    return {
        memory, mosaic_web_version: () => 6, blood_alloc(size) { next += size + 15 & ~15; return next - (size + 15 & ~15); }, blood_free() {},
        mosaic_web_measure_requests(_, ptr) { new Float32Array(memory.buffer, ptr, 4).set([words.length, 0, pool.length, 0]); return 1; },
        mosaic_web_copy_frame(_, at, n, text) {
            new Float32Array(memory.buffer, at, n).set(words);
            new Uint8Array(memory.buffer, text, pool.length).set(pool);
            return 1;
        },
        mosaic_web_supply_text_mask(_, key, ...args) {
            const [ptr, length] = args.slice(-2);
            taken.push([key, ...args.slice(0, -2), Array.from(new Uint8Array(memory.buffer, ptr, length))]);
            return 1;
        },
        mosaic_web_supply_measures: () => 1,
    };
}

test("mask requests are answered with their coverage, and left open without one", () => {
    const taken = [], app = new MosaicModule(maskModule(taken));
    let asked;
    app.measure(() => new Float32Array(), request => { asked = request; return null; });
    assert.deepEqual([asked.key, asked.width, asked.height, asked.text, asked.font.family], [7n, 3, 2, "A", "serif"]);
    assert.deepEqual(taken, []);
    app.measure(() => new Float32Array(), () => ({ alpha: new Uint8Array([0, 9, 0, 0, 8, 0]), ink: [1, 0, 1, 2] }));
    assert.deepEqual(taken, [[7n, 3, 2, 1, 0, 1, 2, [0, 9, 0, 0, 8, 0]]]);
});

test("effects wait for a gesture, and only open what is safe to open", async () => {
    const all = [
        { op: OPEN_URL, id: 1n, url: "https://docs.mosaicui.dev/", newTab: true },
        { op: OPEN_URL, id: 2n, url: "mailto:a@example.org", newTab: true },
        { op: OPEN_URL, id: 3n, url: "data:text/html,x", newTab: true },
        { op: OPEN_URL, id: 4n, url: "/docs", newTab: false },
        { op: COPY_TEXT, id: 5n, text: "nix run" },
    ];
    let queue = [...all];
    const app = { requests: () => queue.splice(0) }, results = [], went = [], copied = [];
    const link = { click() { went.push(["tab", this.href, this.rel]); } };
    const tab = { opener: "page", document: { createElement: () => link, body: { append() {} } } };
    const page = {
        location: { href: "https://mosaicui.dev/x", assign: url => went.push(["here", url]) }, open: () => tab,
        navigator: { userActivation: { isActive: false }, clipboard: { writeText: async text => { copied.push(text); } } },
    };
    const drain = isTrusted => drainEffects({ isTrusted }, app, (id, ok) => results.push([id, ok]), page);
    drain(true);
    assert.equal(queue.length, 5, "the browser would block all of these");
    page.navigator.userActivation.isActive = true;
    drain(false);
    assert.equal(queue.length, 5);
    drain(true);
    assert.deepEqual(went, [["tab", "https://docs.mosaicui.dev/", "noopener noreferrer"], ["here", "mailto:a@example.org"],
        ["here", "https://mosaicui.dev/docs"]]);
    assert.equal(tab.opener, null);
    assert.deepEqual(copied, ["nix run"]);
    await new Promise(setImmediate);
    assert.deepEqual(results, [[1n, true], [2n, true], [3n, false], [4n, true], [5n, true]]);
    delete page.navigator.clipboard;
    queue = [all[4]];
    drain(true);
    assert.deepEqual(results.at(-1), [5n, false]);
});

test("the mounted proof draws on WebGPU, replays after a loss and mirrors its text", { skip }, async t => {
    const devices = fakeGpu(t), created = [];
    let mirror;
    const mount = async (canvas, url, options) => {
        const create = document.createElement;
        document.createElement = tag => {
            const node = create(tag), context = node.getContext;
            created.push(node);
            node.getContext = kind => kind === "webgpu" ? gpuCanvas().getContext(kind) : context(kind);
            return node;
        };
        canvas.after = (...nodes) => { mirror = nodes.at(-1); };
        return mountMosaicHost(canvas, url, { ...options, proof: true, forceBackend: "webgpu" });
    };
    const page = await openPage(mount, wasm, { width: 800, height: 500 });
    t.after(() => page.close());
    const uploads = device => take(device.calls, "write").filter(c => c.buffer.usage & 8).map(c => c.data.length);
    assert.equal(page.app.renderer, "webgpu");
    assert.deepEqual(page.app.reduced, []);
    assert.deepEqual(uploads(devices[0]), [64000], "measuring rounds neither lose nor repeat the upload");
    const [copy] = take(devices[0].calls, "copy");
    assert.ok(copy.size[0] < 400 && copy.size[1] < 400, `${copy.size}`);
    page.pointer("pointermove", 40, 40);
    page.settle();
    assert.deepEqual(uploads(devices[0]), [64000]);

    assert.equal(mirror.textContent, "Glass over type\nContinue");
    assert.equal(mirror.getAttribute("role"), "region");
    assert.equal(mirror.getAttribute("tabindex") ?? mirror.tabIndex ?? null, null);
    assert.deepEqual([page.canvas.tabIndex, page.canvas.getAttribute("role"), page.ime.tabIndex], [0, "application", -1]);

    devices[0].fail();
    await new Promise(setImmediate);
    page.settle();
    assert.equal(devices.length, 2);
    assert.deepEqual(uploads(devices[1]), [64000]);
});

test("the mounted proof draws its tiles without a GPU", { skip }, async t => {
    const page = await openPage((canvas, url, options) =>
        mountMosaicHost(canvas, url, { ...options, proof: true, forceBackend: "canvas" }), wasm, { width: 800, height: 500 });
    t.after(() => page.close());
    assert.equal(page.app.renderer, "canvas2d");
    assert.ok(page.canvas.calls.filter(c => c[0] === "fill").length >= 8000);
    assert.equal(page.app.reduced.length, 2);
});
