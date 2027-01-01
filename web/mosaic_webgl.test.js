import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EMISSION } from "./mosaic_web.js";
import {
    checkBackend, COVER, packSurface, PAINT, PAINTED, QUAD_FLOATS, SPILL_WORDS, SURFACE, SURFACE_WORDS,
} from "./mosaic_gpu_contract.js";
import { initWebGl, openWebGl } from "./mosaic_webgl.js";

// Record the GL boundary. Derive locations from shader declarations so
// missing uniforms, or writes to the wrong program, fail like real GL.
function scratch({ failure, float = true } = {}) {
    const canvas = new EventTarget(), calls = [], live = new Set(), programs = [];
    let current, lost = false;
    const gl = {
        getExtension: name => name === "WEBGL_lose_context" ? { loseContext() { lost = true; } } : float,
        isContextLost: () => lost,
        getError: () => failure === "error" ? 1 : context.NO_ERROR,
        getShaderParameter: () => failure !== "compile",
        shaderSource(shader, source) { shader.source = source; },
        attachShader(p, shader) { (p.shaders ??= []).push(shader); },
        linkProgram(p) {
            programs.push(p);
            const names = new Set();
            for (const { source } of p.shaders) {
                for (const [, list] of source.matchAll(/uniform \w+ ([^;]+);/g))
                    for (const name of list.split(", ")) names.add(name.replace(/\[\d+\]/, "[0]"));
            }
            p.names = [...names];
            p.written = new Set();
        },
        getProgramParameter(p, key) {
            if (key === gl.LINK_STATUS) return failure !== "link";
            if (key === gl.VALIDATE_STATUS) return failure !== "validate";
            assert.equal(key, gl.ACTIVE_UNIFORMS);
            return p.names.length;
        },
        getActiveUniform: (p, index) => ({ name: p.names[index] }),
        getUniformLocation: (p, name) => ({ p, name }),
        useProgram(p) { current = p; },
        readPixels(x, y, w, h, format, type, pixel) {
            if (failure !== "read") pixel.set([255, 0, 0, 255]);
        },
        checkFramebufferStatus() {
            const last = calls.findLast(c => c[0] === "texImage2D" || c[0] === "texStorage2D");
            if (failure === "fbo" || (failure === "float" && last[3] === gl.RGBA16F)) return 0;
            return context.FRAMEBUFFER_COMPLETE;
        },
    };
    const log = name => calls.filter(c => c[0] === name).map(c => c.slice(1));
    const context = new Proxy(gl, {
        get(obj, name) {
            if (/^[A-Z_0-9]+$/.test(name)) return obj[name] ??= name;
            return (...args) => {
                calls.push([name, ...args]);
                if (name.startsWith("create")) {
                    const object = { type: name.slice(6) };
                    live.add(object);
                    return object;
                }
                if (name.startsWith("delete")) {
                    assert.equal(args[0].type, name.slice(6));
                    assert.ok(live.delete(args[0]));
                }
                if (name.startsWith("uniform")) {
                    const location = args[0];
                    assert.equal(location.p, current);
                    current.written.add(location.name);
                }
                return obj[name]?.(...args);
            };
        },
    });
    canvas.getContext = (kind, attributes) => {
        assert.equal(kind, "webgl2");
        assert.ok(attributes.alpha && attributes.premultipliedAlpha && !attributes.preserveDrawingBuffer);
        assert.equal(attributes.antialias, false);
        return context;
    };
    return { canvas, log, gl: context, live, programs, setLost(value) { lost = value; } };
}

const quad = {
    id: 0xfedcba9876543210n, revision: 0xabcdef0123456789n,
    bounds: [20, 10, 300, 180], origin: [30, 20], lightPos: [40, 50], lightHeight: 160,
    lightColor: [1, 1, 1, 1], groutColor: [0, 0, 0, 0], ambient: .35,
    time: 2, progress: .8, bevel: 1.5, gloss: .5, shadowOffset: [1, 2], bloom: .1,
};
const glass = {
    rect: [100, 50, 200, 200], radii: [100, 20, 50, 30], exps: [2, 4, 2, 2], rotation: .5,
    sigma: 0, scale: 1.24, translate: [1, 2], bezel: 57, thickness: 80, index: 1.52, profile: 4,
    displacement: { amplitude: 2, width: 20, power: 2, kind: 1 },
    gloss: .34, dispersion: .7, kernel: { kind: 1, strength: 2 }, easePx: 2.4,
    lights: Array.from({ length: 5 }, (_, i) => Array(16).fill(i + 1)),
};

test("null fallback on unavailable context or failed probes, with no leaked objects", async () => {
    assert.equal(await initWebGl({ getContext: () => null }), null);
    assert.equal(await initWebGl({ getContext() { throw new Error("disabled"); } }), null);
    for (const failure of ["compile", "link", "validate", "read", "error", "fbo"]) {
        const { canvas, live } = scratch({ failure });
        assert.equal(await initWebGl(canvas), null, failure);
        assert.equal(live.size, 0, failure);
    }
});

test("factory uses the host target and synchronous draws populate all program uniforms", async () => {
    const { canvas, log, programs, live, gl } = scratch();
    const gpu = checkBackend(await initWebGl(canvas));
    assert.equal(gpu.kind, "webgl2");
    assert.equal(gpu.canvas, canvas);
    assert.deepEqual(gpu.capabilities, { surfaces: true, contours: true, lightSpill: true, quadBatches: true, easedRim: true });
    gpu.resize(1200, 750, 1.5);
    assert.deepEqual([canvas.width, canvas.height], [1200, 750]);
    assert.equal(gpu.drawBoxes(new Float32Array(32), 800, 500, 1.5), undefined);
    assert.deepEqual(log("drawArraysInstanced").at(-1), [gl.TRIANGLES, 0, 6, 2]);
    assert.equal(log("bufferData").at(-1)[2], gl.STREAM_DRAW);
    gpu.uploadQuadBatch(quad.id, quad.revision, new Float32Array(16), 1);
    gpu.drawQuadBatch({ ...quad, groutColor: [.2, .4, .6, .5] }, 800, 500, 1.5);
    assert.deepEqual(log("scissor").at(-1), [30, 465, 450, 270]);
    assert.deepEqual(log("uniform1i").filter(([u]) => u.name === "pass").map(a => a[1]), [0, 1, 2]);
    gpu.drawBackdrop({ ...glass, sigma: 6 }, { width: 1200, height: 750 }, null, 800, 500, 1.5);
    assert.equal(programs.length, 5);
    assert.equal(log("validateProgram").length, programs.length);
    for (const { names, written } of programs)
        assert.deepEqual([...names.filter(n => n !== "source" && !written.has(n))], []);
    const packed = log("uniform4fv").at(-1)[1];
    assert.equal(packed.length, 100);
    assert.deepEqual([...packed.slice(0, 12)], [200, 150, 100, 100, ...glass.radii, ...glass.exps]);
    assert.deepEqual([...packed.slice(14, 16)], [2, 1.5]);
    assert.equal(packed[28], 4);
    assert.deepEqual([...packed.slice(36)], glass.lights.slice(0, 4).flat());
    assert.equal(log("uniform1f").find(([u]) => u.name === "easePx")[1], 2.4);
    assert.deepEqual(log("viewport").at(-1), [0, 0, 1200, 750]);
    gpu.dispose();
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("GLSL ES 3.00 stages, attribute layout and eased/legacy optical paths", async () => {
    const { canvas, programs } = scratch();
    const gpu = await initWebGl(canvas);
    const validator = spawnSync("glslangValidator", ["--version"]).status === 0;
    for (const { shaders } of programs) {
        assert.equal(shaders.length, 2);
        for (const [i, { source }] of shaders.entries()) {
            assert.match(source, /^#version 300 es\n/);
            assert.equal(source.match(/void main\(\)/g)?.length, 1);
            assert.match(source, i ? /out vec4 result;/ : /gl_Position =/);
            if (validator) {
                const run = spawnSync("glslangValidator", ["--stdin", "-S", i ? "frag" : "vert"],
                    { input: source, encoding: "utf8" });
                assert.equal(run.status, 0, run.stdout + run.stderr);
            }
        }
    }
    const sources = programs.flatMap(p => p.shaders.map(s => s.source));
    const tile = sources.find(s => s.includes("in vec4 p01"));
    assert.deepEqual([...tile.matchAll(/layout\(location=(\d)\) in vec4 (\w+);/g)].map(m => m.slice(1)),
        [["0", "p01"], ["1", "p23"], ["2", "material"], ["3", "color"]]);
    const optics = sources.find(s => s.includes("float deflection"));
    assert.match(optics, /length\(vec2\(d, easePx\)\)/);
    assert.match(optics, /if \(easePx <= 0\.\) fade \*= smoothstep/);
    assert.match(optics, /if \(easePx > 0\.\) color = easedRim/);
    assert.match(optics, /clamp\(ceil\(texels\), 1\., 16\.\)/);
    assert.match(optics, /sum \/ float\(taps\)/);
    assert.match(optics, /\(ior - 1\.\) \* lighting.z \* \.25/);
    gpu.dispose();
});

test("64-byte immutable revisions, stale clears, shadow toggle and release", async () => {
    const { canvas, gl, log, live } = scratch();
    const gpu = await initWebGl(canvas);
    gpu.resize(800, 500, 1);
    const data = new Float32Array(4000 * QUAD_FLOATS), { id, revision } = quad;
    const initial = live.size;
    gpu.uploadQuadBatch(id, revision, data, 4000);
    gpu.uploadQuadBatch(id, revision, data, 4000);
    assert.deepEqual(log("bufferData"), [[gl.ARRAY_BUFFER, data, gl.STATIC_DRAW]]);
    for (let i = 0; i < 4; ++i) {
        assert.deepEqual(log("vertexAttribPointer")[4 + i], [i, 4, gl.FLOAT, false, 64, i * 16]);
        assert.deepEqual(log("vertexAttribDivisor")[4 + i], [i, 1]);
    }
    gpu.drawQuadBatch(quad, 800, 500, 1);
    assert.deepEqual(log("drawArraysInstanced"), Array(3).fill([gl.TRIANGLES, 0, 6, 4000]));
    gpu.uploadQuadBatch(id, revision + 1n, data, 4000);
    assert.equal(log("bufferData").length, 2);
    assert.equal(log("deleteBuffer").length, 1);
    assert.equal(log("deleteVertexArray").length, 1);
    const clears = log("clear").length;
    gpu.drawQuadBatch(quad, 800, 500, 1);
    assert.equal(log("clear").length, clears + 1);
    assert.equal(log("drawArraysInstanced").length, 3);
    gpu.drawQuadBatch({ ...quad, revision: revision + 1n, shadowOffset: [0, 0], bloom: 0 }, 800, 500, 1);
    assert.equal(log("drawArraysInstanced").length, 4);
    assert.equal(log("uniform1i").at(-1)[1], 1);
    gpu.releaseQuadBatch(id);
    gpu.releaseQuadBatch(id);
    assert.equal(live.size, initial);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("crop/stamp caching, no blur for clear glass, RGBA8 fallback and separable passes", async () => {
    for (const options of [{ float: false }, { failure: "float" }, {}]) {
        const { canvas, log, gl } = scratch(options);
        const gpu = await initWebGl({ canvas });
        const source = { width: 1000, height: 500 };
        const crop = { x: 30, y: 40, width: 121, height: 95, stamp: 1 };
        gpu.resize(1000, 500, 1);
        const draw = (sigma, rect = crop) => gpu.drawBackdrop({ ...glass, sigma }, source, rect, 1000, 500, 1);
        draw(0);
        assert.equal(log("drawArrays").length, 1);
        assert.deepEqual(log("pixelStorei"), [[gl.UNPACK_SKIP_PIXELS, 30], [gl.UNPACK_SKIP_ROWS, 40],
            [gl.UNPACK_SKIP_PIXELS, 0], [gl.UNPACK_SKIP_ROWS, 0]]);
        draw(13);
        assert.equal(log("drawArrays").length, 5);
        assert.deepEqual(log("uniform2i").map(a => a.slice(1)), [[2, 0], [1, 0], [0, 1]]);
        assert.deepEqual(log("texImage2D").at(-1).slice(2, 5),
            [options.failure || options.float === false ? gl.RGBA8 : gl.RGBA16F, 31, 24]);
        draw(13);
        assert.equal(log("drawArrays").length, 6);
        assert.equal(log("texSubImage2D").length, 1);
        draw(13, { ...crop, x: 32 });
        draw(13, { ...crop, stamp: 2 });
        draw(0, null);
        draw(0, null);
        assert.equal(log("texSubImage2D").length, 5);
        gpu.dispose();
    }
});

test("context loss notifies the host, restoration recreates resources, dispose detaches", async () => {
    const { canvas, log, setLost, live } = scratch();
    let losses = 0;
    const gpu = await initWebGl(canvas, () => losses++);
    assert.ok(!gpu.isLost());
    setLost(true);
    assert.ok(gpu.isLost());
    live.clear(); // The browser invalidates every object in the old context.
    assert.equal(canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true })), false);
    assert.equal(losses, 1);
    setLost(false);
    assert.ok(gpu.isLost());
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    assert.ok(!gpu.isLost());
    assert.equal(log("validateProgram").length, 10);
    gpu.dispose();
    canvas.dispatchEvent(new Event("webglcontextlost"));
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    assert.equal(losses, 1);
    assert.ok(gpu.isLost());
    assert.equal(live.size, 0);
});

const ref = { id: 0xfedcba9876543211n, revision: 3n };
const field = { rgba: new Uint8Array(64), width: 4, height: 4, viewBox: [0, 0, 2, 2], scale: 1, origin: [-1, -1] };
const surface = {
    rect: [4, 6, 40, 40], radii: [0, 0, 0, 0], exps: [2, 2, 2, 2], rotation: .5, geometry: 2, contour: ref,
    flags: 7, material: [9, 8, 5, .5, .25, 1, 1, .5, .9, 1, 0, 0],
    glass: { ...glass, behind: 0, programs: 0, transmission: [1, 1, 1, 1] },
    medium: { plane: [1, 0, 1, 1], transmission: [.2, .5, .8, 10], inner: ref },
    lights: [glass.lights[0]], spills: [{ slots: glass.lights[1], paint: { kind: 1, color: [1, .5, 0, 1] } }],
    shadows: [{ props: [2, 3, 5, 0], color: [0, 0, 0, .5] }],
    strokes: [{ width: 1, offset: 0, edges: 15, paint: { kind: 1, color: [1, 1, 1, 1] } }],
};

test("surface and clip programs compile, bind every uniform and consume the packed material spans", async () => {
    const { canvas, log, programs, live } = scratch();
    const gpu = await initWebGl(canvas);
    gpu.resize(128, 128, 2);
    gpu.uploadContour(ref.id, ref.revision, field);
    gpu.pushContourClip({ ...surface, inverted: true });
    const input = { width: 128, height: 128 };
    gpu.drawSurface(surface, input, null, 64, 64, 2);
    const validator = spawnSync("glslangValidator", ["--version"]).status === 0;
    const added = programs.filter(p => p.shaders[1].source.includes("vec3 atlasField"));
    assert.equal(added.length, 2);
    for (const { names, written, shaders } of added) {
        assert.deepEqual(names.filter(n => !written.has(n)), []);
        if (validator) {
            const run = spawnSync("glslangValidator", ["--stdin", "-S", "frag"], { input: shaders[1].source, encoding: "utf8" });
            assert.equal(run.status, 0, run.stdout + run.stderr);
        }
    }
    const packed = log("texSubImage2D").find(a => a[8] instanceof Float32Array)[8];
    assert.deepEqual([...packed.slice(72, 76)], [20, 1, 24, 1]);
    assert.deepEqual([...packed.slice(112, 116)], [29, 1, 0, 0]);
    assert.deepEqual(log("uniform1i").filter(a => a[0].name === "mark").map(a => a[1]), [1, 2, 0, 3]);
    gpu.popClip();
    const checks = log("checkFramebufferStatus").length;
    gpu.drawSurface(surface, { source: input }, 64, 64, 2);
    assert.equal(log("checkFramebufferStatus").length, checks);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("resident contours are nearest, revisioned and replayable after losing a context", async () => {
    const { canvas, log, gl, live, setLost } = scratch();
    let losses = 0, restores = 0;
    const factory = await openWebGl(scratch().canvas, { onLost() { losses++; }, onRestored() { restores++; } });
    const gpu = factory.resident(canvas);
    assert.ok(gpu.capabilities.resident && gpu.capabilities.contours && gpu.capabilities.lightSpill);
    const start = live.size;
    const upload = revision => gpu.uploadContour(ref.id, revision, field.rgba, 4, 4, field.viewBox, field);
    upload(1n);
    upload(1n);
    assert.equal(log("texSubImage2D").length, 1);
    assert.deepEqual(log("texStorage2D").at(-1), [gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4]);
    assert.deepEqual(log("texParameteri").slice(-4).map(c => c[2]),
        [gl.CLAMP_TO_EDGE, gl.CLAMP_TO_EDGE, gl.NEAREST, gl.NEAREST]);
    const texture = log("bindTexture").at(-1)[1];
    upload(2n);
    assert.equal(log("texSubImage2D").length, 2);
    assert.deepEqual(log("deleteTexture").at(-1), [texture]);
    gpu.releaseContour(ref.id);
    gpu.releaseContour(ref.id);
    assert.equal(live.size, start);
    upload(ref.revision);
    setLost(true);
    live.clear();
    assert.equal(canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true })), false);
    upload(ref.revision);
    assert.equal(log("texSubImage2D").length, 3);
    setLost(false);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    assert.deepEqual([gpu.isLost(), losses, restores], [false, 1, 1]);
    upload(ref.revision);
    assert.equal(log("texSubImage2D").length, 4);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("stale contours never draw and nested inverted clips also mask legacy draws", async () => {
    const { canvas, log } = scratch();
    const gpu = await initWebGl(canvas);
    gpu.resize(128, 128, 2);
    gpu.uploadContour(ref.id, ref.revision, field);
    gpu.pushContourClip(surface);
    gpu.pushContourClip({ ...surface, inverted: true });
    gpu.drawBoxes(new Float32Array(16), 64, 64, 2);
    assert.deepEqual(log("uniform4f").filter(a => a[0].name === "turn").map(a => a[4]), [1, -1]);
    gpu.popClip();
    gpu.popClip();
    gpu.releaseContour(ref.id);
    gpu.drawSurface(surface, null, null, 64, 64, 2);
    assert.equal(log("uniform1i").filter(a => a[0].name === "mark").length, 0);
    gpu.dispose();
});

test("material blur pools linear RGBA8 when half float attachments are unavailable", async () => {
    for (const options of [{ float: false }, { failure: "float" }]) {
        const { canvas, log, gl } = scratch(options);
        const gpu = await initWebGl(canvas);
        gpu.resize(128, 128, 1);
        gpu.uploadContour(ref.id, ref.revision, field);
        const cmd = { ...surface, glass: { ...surface.glass, sigma: 8 } };
        const draw = () => gpu.drawSurface(cmd, { width: 128, height: 128 }, null, 128, 128, 1);
        const checks = log("checkFramebufferStatus").length;
        for (let i = 0; i < 3; i++) draw();
        const allocated = log("texStorage2D").length;
        draw();
        assert.equal(log("checkFramebufferStatus").length, checks);
        assert.equal(log("texStorage2D").length, allocated);
        assert.equal(log("texStorage2D").filter(c => c[2] === gl.RGBA8 && c[3] === 64 && c[4] === 64).length, 2);
        gpu.dispose();
    }
});

test("resident material honors absolute offsets, captures before marks and keeps the write crop separate", async () => {
    const { canvas, log, gl, live } = scratch();
    const gpu = (await openWebGl(scratch().canvas)).resident(canvas);
    const atlas = gpu.uploadContour(ref.id, ref.revision, field);
    const first = 8, span = first + SURFACE_WORDS, words = new Float32Array(4 * (span + 9));
    const area = [1, 2, 60, 62], read = [0, 0, 80, 80];
    packSurface(words, first, surface, { write: area, read, uv: atlas.uv, page: 0, innerPage: 0,
        lights: [span, 1, span + 4, 1], paint: [0, 0, 4, 1], dpr: 1 });
    words.set([24, 24, 16, 16, 0, 0, 0, 0, 2, 2, 2, 2, 1, 0, 0, 0], 16);
    words.set(surface.lights[0], span * 4);
    words.set(surface.spills[0].slots, (span + 4) * 4);
    const snap = { x: 0, y: 0, width: 80, height: 80, source: null, sigma: 0, reduction: 1 };
    const draw = { kind: SURFACE, pages: [atlas], first, area, snap, shadows: surface.shadows };
    const frame = { width: 100, height: 100, dpr: 1, words, wordCount: words.length / 4, itemCount: 0,
        passes: [{ clear: [.5, .5, .5, 1], snaps: [], draws: [] }, { snaps: [snap], draws: [draw] }] };
    const checks = log("checkFramebufferStatus").length;
    gpu.render(frame);
    assert.deepEqual(log("scissor"), [[1, 2, 59, 60]]);
    assert.equal(log("uniform1i").find(a => a[0].name === "first")[1], first);
    assert.deepEqual(log("copyTexSubImage2D"), Array(2).fill([gl.TEXTURE_2D, 0, 0, 0, 1, 2, 59, 60]));
    assert.deepEqual(log("uniform4fv").find(a => a[0].name === "region")[1], read);
    assert.equal(log("drawArrays").length, 4); // capture, spill, shadow, face
    assert.equal(snap.surface, null);
    gpu.render(frame);
    assert.equal(log("checkFramebufferStatus").length, checks);
    gpu.dispose();
    assert.equal(live.size, 0);
});

function layerFrame(layer, area) {
    // Match the planner: a spill-only surface, then a picture and its light.
    const first = 4, span = first + SURFACE_WORDS;
    const words = new Float32Array(4 * (span + SPILL_WORDS));
    words.set([PAINT.PICTURE, 0, .5, 1, 32, 32, 1, 0, 0, 0, 1, 1, 1 / 64, 1 / 64, 1, 0]);
    const record = { rect: [16, 16, 32, 32], geometry: 0, rotation: 0, flags: 0 };
    packSurface(words, first, record, { write: area, lights: [0, 0, span, 1], dpr: 1 });
    words.set(surface.spills[0].slots, span * 4);
    const items = new Float32Array(64);
    const draws = [PAINTED, EMISSION].map((kind, first) => {
        items.set([...area, COVER.ALL, 0, 0, 0], first * 32);
        items.set([0, 1, 0, 0], first * 32 + 28);
        return { kind, first, count: 1, area, pages: [], picture: layer };
    });
    return { width: 64, height: 64, dpr: 1, words, wordCount: words.length / 4, items, itemCount: 2, passes: [
        { target: layer, clear: [0, 0, 0, 0], snaps: [], draws: [{ kind: SURFACE, record, first, area }] },
        { clear: [.1, .1, .1, 1], snaps: [], draws },
    ] };
}

test("resident layers share a contour mask across coverage and linear emission", async () => {
    const { canvas, log, gl, live } = scratch();
    const gpu = (await openWebGl(scratch().canvas)).resident(canvas);
    assert.ok(gpu.capabilities.emission);
    const contour = gpu.uploadContour(ref.id, ref.revision, field);
    const layer = { layer: true }, area = [0, 0, 64, 64];
    const contourClips = [{ contour, rect: [8, 8, 48, 48] }];
    const frame = layerFrame(layer, area);
    for (const draw of frame.passes[1].draws) draw.contourClips = contourClips;
    gpu.render(frame);
    const flags = name => log("uniform1i").filter(([u]) => u.name === name).map(([, value]) => value);
    assert.deepEqual(flags("masked").slice(-2), [1, 1]);
    assert.deepEqual(flags("emitting"), [0, 1]);
    assert.equal(log("drawArrays").length, 2); // One spill and one shared clip mask.
    assert.deepEqual(log("copyTexSubImage2D"), [[gl.TEXTURE_2D, 0, 0, 0, ...area]]);
    assert.equal(layer.surface, null);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("nested transparent layers keep light separate, attenuate it under coverage and reuse both textures", async () => {
    const { canvas, log, gl, live } = scratch({ float: false });
    const gpu = (await openWebGl(scratch().canvas)).resident(canvas);
    const inner = { layer: true }, outer = { layer: true };
    const frame = layerFrame(inner, [0, 0, 64, 64]);
    const [picture, light] = frame.passes[1].draws;
    frame.passes.splice(1, 0, { target: outer, clear: [0, 0, 0, 0], snaps: [],
        draws: [picture, light, picture] });
    frame.passes[2].draws = [picture, light].map(draw => ({ ...draw, picture: outer }));
    gpu.render(frame);
    const glowCount = () => log("texStorage2D").filter(a => a[2] === gl.SRGB8_ALPHA8 && a[3] === 64).length;
    assert.equal(glowCount(), 2);
    assert.ok(log("blendFunc").some(([src, dst]) => src === gl.ZERO && dst === gl.ONE_MINUS_SRC_ALPHA));
    assert.equal(log("copyTexSubImage2D").length, 1); // Only the opaque destination needs a copy.
    assert.equal(inner.surface, null);
    assert.equal(outer.surface, null);
    gpu.render(frame);
    assert.equal(glowCount(), 2);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("transparent page light reaches a glass capture and presentation, then clears with the page", async () => {
    const { canvas, log, gl, live } = scratch();
    const gpu = (await openWebGl(scratch().canvas)).resident(canvas);
    const frame = layerFrame({ layer: true }, [0, 0, 64, 64]);
    frame.passes[1].clear = [0, 0, 0, 0];
    const snap = { x: 0, y: 0, width: 16, height: 16, source: null, reduction: 1, sigma: 0 };
    frame.passes.push({ snaps: [snap], draws: [] });
    gpu.render(frame);
    assert.equal(log("texStorage2D").filter(a => a[2] === gl.RGBA16F && a[3] === 64).length, 2);
    assert.equal(log("uniform1i").find(([u]) => u.name === "lit")[1], 1);
    assert.equal(log("blitFramebuffer").length, 0);
    gpu.render({ ...frame, passes: [{ clear: [0, 0, 0, 0], snaps: [snap], draws: [] }] });
    assert.equal(log("blitFramebuffer").length, 1);
    gpu.dispose();
    assert.equal(live.size, 0);
});

test("transparent page composites light only over the emitting region, with canvas Y flipped", async () => {
    const { canvas, log } = scratch();
    const gpu = (await openWebGl(scratch().canvas)).resident(canvas);
    const frame = layerFrame({ layer: true }, [5, 10, 24, 40]);
    frame.passes[1].clear = [0, 0, 0, 0];
    gpu.render(frame);
    assert.equal(log("blitFramebuffer").length, 1);
    assert.deepEqual(log("scissor").at(-1), [5, 24, 19, 30]);
    gpu.dispose();
});
