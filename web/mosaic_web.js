// Browser WebGPU + WASM host for `build/mosaic_web.wasm`.
// Runs Mosaic's pure-Blood core/layout/widgets/syntax compiled to `wasm32-unknown-unknown`
// and renders the 16-float command stream natively on browser WebGPU (`navigator.gpu`)
// with superellipse SDF shapes + Snell-law chromatic Liquid Glass refraction (Canvas 2D fallback).

const FLOATS_PER_CMD = 16;
const MAX_CMDS = 512;

const SHAPE_WGSL = /* wgsl */ `
struct Uniforms { viewport: vec2<f32>, scale: f32, _pad: f32 };
@group(0) @binding(0) var<uniform> u: Uniforms;
struct Cmd {
    rect: vec4<f32>,   // (x, y, w, h)
    color: vec4<f32>,  // linear RGBA
    geom: vec4<f32>,   // (radius, exp, blur, bezel)
    optics: vec4<f32>, // (thickness, ior, dispersion, kind)
};
@group(0) @binding(1) var<storage, read> cmds: array<Cmd>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) world: vec2<f32>,
    @location(1) @interpolate(flat) idx: u32,
};

var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
    vec2(0.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
    let c = cmds[ii];
    let pad = 2.0;
    let lo = c.rect.xy - vec2(pad);
    let hi = c.rect.xy + c.rect.zw + vec2(pad);
    let world = lo + CORNERS[vi] * (hi - lo);
    let ndc = world / u.viewport * 2.0 - vec2(1.0);
    var out: VsOut;
    out.pos = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    out.world = world;
    out.idx = ii;
    return out;
}

fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (abs(n - 2.0) < 1e-4) { return length(v); }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let c = cmds[in.idx];
    let half = c.rect.zw * 0.5;
    let center = c.rect.xy + half;
    let r = min(c.geom.x, min(half.x, half.y));
    let n = max(c.geom.y, 2.0);
    let q = abs(in.world - center) - half + vec2(r);
    let d = pnorm(max(q, vec2(0.0)), n) - r + min(max(q.x, q.y), 0.0);
    let aa = max(fwidth(d), 1e-4);
    let cov = clamp(0.5 - d / aa, 0.0, 1.0);
    let a = c.color.a * cov;
    return vec4(c.color.rgb * a, a);
}
`;

const BACKDROP_WGSL = /* wgsl */ `
struct Uniforms { viewport: vec2<f32>, scale: f32, _pad: f32 };
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var lin_samp: sampler;
struct Cmd {
    rect: vec4<f32>,
    color: vec4<f32>,
    geom: vec4<f32>,
    optics: vec4<f32>,
};
@group(0) @binding(3) var<storage, read> cmds: array<Cmd>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) world: vec2<f32>,
    @location(1) @interpolate(flat) idx: u32,
};

var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
    vec2(0.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
    let c = cmds[ii];
    let world = c.rect.xy + CORNERS[vi] * c.rect.zw;
    let ndc = world / u.viewport * 2.0 - vec2(1.0);
    var out: VsOut;
    out.pos = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    out.world = world;
    out.idx = ii;
    return out;
}

fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (abs(n - 2.0) < 1e-4) { return length(v); }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

fn snell_tan(inc_tan: f32, inc_sin: f32, ior: f32) -> f32 {
    let r_sin = inc_sin / max(ior, 1.0001);
    let r_cos = sqrt(max(1.0 - r_sin * r_sin, 1e-6));
    let r_tan = r_sin / r_cos;
    return (inc_tan - r_tan) / max(1.0 + inc_tan * r_tan, 1e-6);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let c = cmds[in.idx];
    let half = c.rect.zw * 0.5;
    let center = c.rect.xy + half;
    let r = min(c.geom.x, min(half.x, half.y));
    let n = max(c.geom.y, 2.0);
    let q = abs(in.world - center) - half + vec2(r);
    let d = pnorm(max(q, vec2(0.0)), n) - r + min(max(q.x, q.y), 0.0);
    let grad = vec2(dpdx(d), dpdy(d));
    let aa = max(length(grad), 1e-4);
    let mask = clamp(0.5 - d / aa, 0.0, 1.0);
    if (mask <= 0.0) { discard; }

    let bezel = max(c.geom.w, 0.0);
    let thickness = max(c.optics.x, 0.0);
    let ior = max(c.optics.y, 1.0001);
    let disp = clamp(c.optics.z, 0.0, 1.0);
    let normal = grad / aa;

    var off_g = vec2(0.0);
    var off_r = vec2(0.0);
    var off_b = vec2(0.0);
    if (bezel > 0.0 && d <= 0.0 && d >= -bezel) {
        let x = clamp(-d / bezel, 0.0, 1.0);
        let v = clamp(1.0 - x, 0.0, 0.999);
        let root = max(1.0 - v * v * v * v, 0.0);
        let denom = sqrt(root) * sqrt(sqrt(root));
        let slope = (v * v * v / max(denom, 0.001)) * (thickness / bezel);
        let inc_tan = abs(slope);
        let inc_sin = inc_tan * inverseSqrt(1.0 + inc_tan * inc_tan);
        let edge_fade = smoothstep(0.0, aa, -d) * smoothstep(0.0, aa, d + bezel);
        let dir = -normal * (thickness * sign(slope) * edge_fade);
        off_g = dir * snell_tan(inc_tan, inc_sin, ior);
        let dn = (ior - 1.0) * disp * 0.25;
        off_r = dir * snell_tan(inc_tan, inc_sin, max(ior - dn, 1.0001));
        off_b = dir * snell_tan(inc_tan, inc_sin, ior + dn);
    }

    let uv_g = clamp((in.world + off_g) / u.viewport, vec2(0.0), vec2(1.0));
    let uv_r = clamp((in.world + off_r) / u.viewport, vec2(0.0), vec2(1.0));
    let uv_b = clamp((in.world + off_b) / u.viewport, vec2(0.0), vec2(1.0));
    let cr = textureSampleLevel(src_tex, lin_samp, uv_r, 0.0);
    let cg = textureSampleLevel(src_tex, lin_samp, uv_g, 0.0);
    let cb = textureSampleLevel(src_tex, lin_samp, uv_b, 0.0);
    var col = vec4(cr.r, cg.g, cb.b, 1.0);

    // Specular rim highlight + glass tint.
    let rim = smoothstep(-bezel, 0.0, d) * (0.28 + 0.35 * max(-normal.y, 0.0));
    col = vec4(mix(col.rgb, c.color.rgb, c.color.a) + vec3(rim * 0.45), 1.0);
    return col * mask;
}
`;

const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var lin_samp: sampler;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VsOut {
    let x = f32((vi & 1u) << 2u) - 1.0;
    let y = f32((vi & 2u) << 1u) - 1.0;
    return VsOut(vec4(x, y, 0.0, 1.0), vec2((x + 1.0) * 0.5, (1.0 - y) * 0.5));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return textureSample(src_tex, lin_samp, in.uv);
}
`;

async function initWebGpu(canvas) {
    if (typeof navigator === "undefined" || !navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const context = canvas.getContext("webgpu");
    if (!context) return null;
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "premultiplied" });

    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const uniformBuf = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const cmdBuf = device.createBuffer({
        size: MAX_CMDS * FLOATS_PER_CMD * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const premulBlend = {
        color: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
        alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
    };

    const shapeMod = device.createShaderModule({ code: SHAPE_WGSL });
    const shapePipeline = device.createRenderPipeline({
        layout: "auto",
        vertex: { module: shapeMod, entryPoint: "vs_main" },
        fragment: { module: shapeMod, entryPoint: "fs_main", targets: [{ format, blend: premulBlend }] },
        primitive: { topology: "triangle-list" },
    });

    const bdMod = device.createShaderModule({ code: BACKDROP_WGSL });
    const backdropPipeline = device.createRenderPipeline({
        layout: "auto",
        vertex: { module: bdMod, entryPoint: "vs_main" },
        fragment: { module: bdMod, entryPoint: "fs_main", targets: [{ format, blend: premulBlend }] },
        primitive: { topology: "triangle-list" },
    });

    const blitMod = device.createShaderModule({ code: BLIT_WGSL });
    const blitPipeline = device.createRenderPipeline({
        layout: "auto",
        vertex: { module: blitMod, entryPoint: "vs_main" },
        fragment: { module: blitMod, entryPoint: "fs_main", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
    });

    let offW = 0, offH = 0, canvasTex = null, snapTex = null;
    const ensureTargets = (w, h) => {
        if (canvasTex && offW === w && offH === h) return;
        if (canvasTex) canvasTex.destroy();
        if (snapTex) snapTex.destroy();
        offW = w; offH = h;
        canvasTex = device.createTexture({
            size: [w, h], format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
        snapTex = device.createTexture({
            size: [w, h], format,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
    };

    const packed = new Float32Array(MAX_CMDS * FLOATS_PER_CMD);
    const shapeBg = device.createBindGroup({
        layout: shapePipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: { buffer: cmdBuf } },
        ],
    });

    return {
        render(view, count, w, h, dpr, darkMode) {
            ensureTargets(canvas.width, canvas.height);
            device.queue.writeBuffer(uniformBuf, 0, new Float32Array([w, h, dpr, 0]));
            // Re-pack from Mosaic stream into WGSL Cmd struct layout: rect, color, geom, optics.
            for (let i = 0; i < count; i++) {
                const s = i * FLOATS_PER_CMD;
                packed[s + 0] = view[s + 1]; packed[s + 1] = view[s + 2]; packed[s + 2] = view[s + 3]; packed[s + 3] = view[s + 4];
                packed[s + 4] = view[s + 5]; packed[s + 5] = view[s + 6]; packed[s + 6] = view[s + 7]; packed[s + 7] = view[s + 8];
                packed[s + 8] = view[s + 9]; packed[s + 9] = view[s + 10]; packed[s + 10] = view[s + 11]; packed[s + 11] = view[s + 12];
                packed[s + 12] = view[s + 13]; packed[s + 13] = view[s + 14]; packed[s + 14] = view[s + 15]; packed[s + 15] = view[s + 0];
            }
            if (count > 0) {
                device.queue.writeBuffer(cmdBuf, 0, packed.subarray(0, count * FLOATS_PER_CMD));
            }

            const clear = darkMode ? { r: 0.013, g: 0.013, b: 0.027, a: 1 } : { r: 0.87, g: 0.89, b: 0.92, a: 1 };
            const enc = device.createCommandEncoder();
            let cleared = false;

            for (let i = 0; i < count; i++) {
                const kind = view[i * FLOATS_PER_CMD];
                if (kind < 0.5) {
                    const pass = enc.beginRenderPass({
                        colorAttachments: [{
                            view: canvasTex.createView(),
                            loadOp: cleared ? "load" : "clear",
                            storeOp: "store",
                            clearValue: clear,
                        }],
                    });
                    cleared = true;
                    pass.setPipeline(shapePipeline);
                    pass.setBindGroup(0, shapeBg);
                    pass.draw(6, 1, 0, i);
                    pass.end();
                } else {
                    enc.copyTextureToTexture({ texture: canvasTex }, { texture: snapTex }, [offW, offH]);
                    const bdBg = device.createBindGroup({
                        layout: backdropPipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: { buffer: uniformBuf } },
                            { binding: 1, resource: snapTex.createView() },
                            { binding: 2, resource: sampler },
                            { binding: 3, resource: { buffer: cmdBuf } },
                        ],
                    });
                    const pass = enc.beginRenderPass({
                        colorAttachments: [{
                            view: canvasTex.createView(),
                            loadOp: cleared ? "load" : "clear",
                            storeOp: "store",
                            clearValue: clear,
                        }],
                    });
                    cleared = true;
                    pass.setPipeline(backdropPipeline);
                    pass.setBindGroup(0, bdBg);
                    pass.draw(6, 1, 0, i);
                    pass.end();
                }
            }

            const blitBg = device.createBindGroup({
                layout: blitPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: canvasTex.createView() },
                    { binding: 1, resource: sampler },
                ],
            });
            const presentPass = enc.beginRenderPass({
                colorAttachments: [{
                    view: context.getCurrentTexture().createView(),
                    loadOp: "clear",
                    storeOp: "store",
                    clearValue: clear,
                }],
            });
            presentPass.setPipeline(blitPipeline);
            presentPass.setBindGroup(0, blitBg);
            presentPass.draw(3, 1, 0, 0);
            presentPass.end();
            device.queue.submit([enc.finish()]);
        },
    };
}

export async function mountMosaicWeb(canvas, wasmUrl = "../build/mosaic_web.wasm") {
    const resp = await fetch(wasmUrl);
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    if (typeof exp.__wasm_call_ctors === "function") {
        exp.__wasm_call_ctors();
    }

    const cmdByteLen = MAX_CMDS * FLOATS_PER_CMD * 4;
    const cmdPtr = exp.blood_alloc(cmdByteLen, 16) >>> 0;
    if (!cmdPtr) throw new Error("mosaic_web: blood_alloc failed");

    let pointerX = window.innerWidth * 0.5;
    let pointerY = window.innerHeight * 0.5;
    let darkMode = window.matchMedia("(prefers-color-scheme: dark)").matches ? 1 : 0;
    let dslSource = null;

    const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
        canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
    };
    window.addEventListener("resize", resize);
    resize();

    const gpu = await initWebGpu(canvas);
    const ctx2d = gpu ? null : canvas.getContext("2d");

    canvas.addEventListener("pointermove", (e) => {
        pointerX = e.clientX;
        pointerY = e.clientY;
    });

    const start = performance.now();
    const frame = (now) => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const dpr = window.devicePixelRatio || 1;
        const timeS = (now - start) / 1000;

        let count = 0;
        if (dslSource) {
            const encoded = new TextEncoder().encode(dslSource);
            const srcPtr = exp.blood_alloc(encoded.length, 4) >>> 0;
            new Uint8Array(exp.memory.buffer, srcPtr, encoded.length).set(encoded);
            count = exp.mosaic_web_eval_dsl(srcPtr, encoded.length, w, h, cmdPtr, MAX_CMDS * FLOATS_PER_CMD) >>> 0;
            exp.blood_free(srcPtr, encoded.length);
        } else {
            count = exp.mosaic_web_render_demo(w, h, pointerX, pointerY, timeS, darkMode, cmdPtr, MAX_CMDS * FLOATS_PER_CMD) >>> 0;
        }

        const view = new Float32Array(exp.memory.buffer, cmdPtr, count * FLOATS_PER_CMD);
        if (gpu) {
            gpu.render(view, count, w, h, dpr, darkMode);
        } else if (ctx2d) {
            ctx2d.save();
            ctx2d.scale(dpr, dpr);
            ctx2d.fillStyle = darkMode ? "#1e1e2e" : "#eff1f5";
            ctx2d.fillRect(0, 0, w, h);
            for (let i = 0; i < count; i++) {
                const o = i * FLOATS_PER_CMD;
                const kind = view[o + 0];
                const x = view[o + 1], y = view[o + 2], cw = view[o + 3], ch = view[o + 4];
                const r = Math.round(Math.pow(Math.max(0, view[o + 5]), 1 / 2.2) * 255);
                const g = Math.round(Math.pow(Math.max(0, view[o + 6]), 1 / 2.2) * 255);
                const b = Math.round(Math.pow(Math.max(0, view[o + 7]), 1 / 2.2) * 255);
                const a = view[o + 8];
                const rad = view[o + 9];
                ctx2d.beginPath();
                ctx2d.roundRect(x, y, cw, ch, rad);
                ctx2d.fillStyle = `rgba(${r},${g},${b},${kind === 1 ? Math.max(a, 0.22) : a})`;
                ctx2d.fill();
                if (kind === 1) {
                    ctx2d.strokeStyle = "rgba(255,255,255,0.45)";
                    ctx2d.lineWidth = 1.5;
                    ctx2d.stroke();
                }
            }
            ctx2d.restore();
        }
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    return {
        version: exp.mosaic_web_version() >>> 0,
        renderer: gpu ? "webgpu" : "canvas2d",
        setDarkMode: (d) => { darkMode = d ? 1 : 0; },
        setDslSource: (s) => { dslSource = s; },
    };
}
