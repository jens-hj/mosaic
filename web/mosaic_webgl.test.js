import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { checkBackend, QUAD_FLOATS } from "./mosaic_gpu_contract.js";
import { initWebGl } from "./mosaic_webgl.js";

// Record the GL boundary. Derive locations from shader declarations so
// missing uniforms, or writes to the wrong program, fail like real GL.
function scratch({ failure, float = true } = {}) {
    const canvas = new EventTarget(), calls = [], live = new Set(), programs = [];
    let current, lost = false;
    const gl = {
        getExtension: () => float,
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
            if (failure === "fbo" || (failure === "float" && log("texImage2D").at(-1)[2] === gl.RGBA16F)) return 0;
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
        assert.ok(attributes.alpha && attributes.premultipliedAlpha && attributes.preserveDrawingBuffer);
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
    assert.deepEqual(gpu.capabilities, { surfaces: false, contours: false, lightSpill: false, quadBatches: true, easedRim: true });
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
