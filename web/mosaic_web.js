// Browser WebGPU + WASM host for `build/mosaic_web.wasm` (Protocol v3 — 24 floats/cmd).
// Runs Mosaic's pure-Blood core/layout/widgets/syntax compiled to `wasm32-unknown-unknown`
// and renders with multi-shader WebGPU passes:
// - `SHAPE_WGSL`: superellipse boxes + ellipses, solid + Linear/Radial/Angular gradients, SDF strokes, drop shadows
// - `GAUSSIAN_WGSL`: separable 2-pass H + V Gaussian blur into pooled ping-pong textures
// - `BACKDROP_WGSL`: Snell-law 3-channel chromatic dispersion, inward rim displacement, grazing bezel lights, glass tint
// - `BLIT_WGSL`: fullscreen presentation pass (with Canvas 2D fallback when WebGPU is unavailable)

const FLOATS_PER_CMD = 24;
const MAX_CMDS = 512;

const SHAPE_WGSL = /* wgsl */ `
struct Uniforms { viewport: vec2<f32>, scale: f32, _pad: f32 };
@group(0) @binding(0) var<uniform> u: Uniforms;
struct Cmd {
    rect: vec4<f32>,   // (x, y, w, h)
    color0: vec4<f32>, // linear RGBA (fill or grad stop 0)
    color1: vec4<f32>, // linear RGBA (grad stop 1 or stroke color)
    geom: vec4<f32>,   // (radius, exp, geom_kind, grad_mode)
    effect: vec4<f32>, // (shadow_dy, shadow_alpha, _, _)
    extra: vec4<f32>,  // (dispersion, stroke_w, shadow_blur, kind)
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
    let pad = max(c.extra.z + abs(c.effect.x), 0.0) + max(c.extra.y, 0.0) + 3.0;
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

fn eval_sdf(p: vec2<f32>, half: vec2<f32>, radius: f32, exp_n: f32, geom_kind: f32) -> f32 {
    if (geom_kind > 0.5) {
        let safe_h = max(half, vec2(1e-4));
        let k0 = length(p / safe_h);
        let k1 = length(p / (safe_h * safe_h));
        return select(k0 * (k0 - 1.0) / max(k1, 1e-5), -min(safe_h.x, safe_h.y), k0 < 1e-5);
    }
    let r = min(radius, min(half.x, half.y));
    let n = max(exp_n, 2.0);
    let q = abs(p) - half + vec2(r);
    return pnorm(max(q, vec2(0.0)), n) - r + min(max(q.x, q.y), 0.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let c = cmds[in.idx];
    let half = c.rect.zw * 0.5;
    let center = c.rect.xy + half;
    let p = in.world - center;
    let d = eval_sdf(p, half, c.geom.x, c.geom.y, c.geom.z);
    let aa = max(fwidth(d), 1e-4);

    // 1. Optional analytical drop shadow behind shape.
    var out_col = vec4(0.0);
    let sh_blur = c.extra.z;
    if (sh_blur > 0.5 && c.effect.y > 0.001) {
        let sd = eval_sdf(p - vec2(0.0, c.effect.x), half, c.geom.x, c.geom.y, c.geom.z);
        let sh_a = (1.0 - smoothstep(-sh_blur * 0.2, sh_blur, sd)) * c.effect.y;
        out_col = vec4(0.0, 0.0, 0.0, sh_a);
    }

    // 2. Fill (solid, linear, radial, or angular gradient).
    let cov = clamp(0.5 - d / aa, 0.0, 1.0);
    if (cov > 0.0) {
        let uv = clamp((in.world - c.rect.xy) / max(c.rect.zw, vec2(1.0)), vec2(0.0), vec2(1.0));
        var fill = c.color0;
        let gm = c.geom.w;
        if (gm > 2.5) {
            let ang = fract((atan2(p.y, p.x) + 3.14159265) / 6.2831853);
            fill = mix(c.color0, c.color1, ang);
        } else if (gm > 1.5) {
            let rad = clamp(length((uv - vec2(0.5)) * 2.0), 0.0, 1.0);
            fill = mix(c.color0, c.color1, rad);
        } else if (gm > 0.5) {
            let t = clamp((uv.x + uv.y) * 0.5, 0.0, 1.0);
            fill = mix(c.color0, c.color1, t);
        }
        let fa = fill.a * cov;
        let src = vec4(fill.rgb * fa, fa);
        out_col = src + out_col * (1.0 - src.a);
    }

    // 3. Optional inset SDF stroke.
    let sw = c.extra.y;
    if (sw > 0.05) {
        let band = abs(d + sw * 0.5) - sw * 0.5;
        let scov = clamp(0.5 - band / aa, 0.0, 1.0);
        if (scov > 0.0) {
            let scol = select(vec4(1.0, 1.0, 1.0, 0.25), c.color1, c.geom.w < 0.5);
            let sa = scol.a * scov;
            let ssrc = vec4(scol.rgb * sa, sa);
            out_col = ssrc + out_col * (1.0 - ssrc.a);
        }
    }

    if (out_col.a <= 0.0005) { discard; }
    return out_col;
}
`;

const GAUSSIAN_WGSL = /* wgsl */ `
struct BlurU { dir_sigma: vec4<f32> }; // (dir.x, dir.y, sigma_px, 0)
@group(0) @binding(0) var<uniform> bu: BlurU;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var lin_samp: sampler;

struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VsOut {
    let x = f32((vi & 1u) << 2u) - 1.0;
    let y = f32((vi & 2u) << 1u) - 1.0;
    return VsOut(vec4(x, y, 0.0, 1.0), vec2((x + 1.0) * 0.5, (1.0 - y) * 0.5));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let dims = vec2<f32>(textureDimensions(src_tex));
    let sigma = max(bu.dir_sigma.z, 0.25);
    let step_uv = bu.dir_sigma.xy / max(dims, vec2(1.0));
    let radius = min(i32(ceil(sigma * 2.5)), 12);
    var sum = textureSampleLevel(src_tex, lin_samp, in.uv, 0.0);
    var wsum = 1.0;
    for (var i = 1; i <= radius; i++) {
        let fi = f32(i);
        let w = exp(-(fi * fi) / (2.0 * sigma * sigma));
        sum += (textureSampleLevel(src_tex, lin_samp, clamp(in.uv + step_uv * fi, vec2(0.0), vec2(1.0)), 0.0)
              + textureSampleLevel(src_tex, lin_samp, clamp(in.uv - step_uv * fi, vec2(0.0), vec2(1.0)), 0.0)) * w;
        wsum += 2.0 * w;
    }
    return sum / wsum;
}
`;

const BACKDROP_WGSL = /* wgsl */ `
struct Uniforms { viewport: vec2<f32>, scale: f32, _pad: f32 };
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var lin_samp: sampler;
struct Cmd {
    rect: vec4<f32>,
    color0: vec4<f32>, // tint
    color1: vec4<f32>, // border
    geom: vec4<f32>,   // (radius, exp, _, gloss)
    effect: vec4<f32>, // (blur_sigma, bezel, thickness, ior)
    extra: vec4<f32>,  // (dispersion, border_w, _, kind)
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

    let bezel = max(c.effect.y, 0.0);
    let thickness = max(c.effect.z, 0.0);
    let ior = max(c.effect.w, 1.0001);
    let disp = clamp(c.extra.x, 0.0, 1.0);
    let normal = grad / aa;

    var off_g = vec2(0.0);
    var off_r = vec2(0.0);
    var off_b = vec2(0.0);
    let has_refract = smoothstep(0.0, aa, bezel);
    if (has_refract > 0.001 && d <= 0.0 && d >= -bezel) {
        let x = clamp(-d / max(bezel, 1e-4), 0.0, 1.0);
        let v = clamp(1.0 - x, 0.0, 0.999);
        let root = max(1.0 - v * v * v * v, 0.0);
        let denom = sqrt(root) * sqrt(sqrt(root));
        let slope = (v * v * v / max(denom, 0.001)) * (thickness / max(bezel, 1e-4));
        let inc_tan = abs(slope);
        let inc_sin = inc_tan * inverseSqrt(1.0 + inc_tan * inc_tan);
        let edge_fade = smoothstep(0.0, aa, -d) * smoothstep(0.0, aa, d + bezel) * has_refract;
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

    // Dual grazing bezel lights (90° top + 270° bottom) + glass tint + rim stroke.
    let rim_band = smoothstep(-max(bezel, 2.0), 0.0, d);
    let top_light = pow(max(-normal.y, 0.0), 2.0) * 0.44;
    let bot_light = pow(max(normal.y, 0.0), 2.0) * 0.28;
    let spec = rim_band * (top_light + bot_light) * (0.4 + c.geom.w);
    let rgb = mix(col.rgb, c.color0.rgb, c.color0.a) + vec3(spec);
    let border_cov = clamp(0.5 - (abs(d + 0.75) - 0.75) / aa, 0.0, 1.0);
    let final_rgb = mix(rgb, c.color1.rgb, c.color1.a * border_cov);
    return vec4(final_rgb * mask, mask);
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

export async function initWebGpu(canvas) {
    if (typeof navigator === "undefined" || !navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const context = canvas.getContext("webgpu");
    if (!context) return null;
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "premultiplied" });

    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const uniformBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const blurHUniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const blurVUniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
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

    const gaussMod = device.createShaderModule({ code: GAUSSIAN_WGSL });
    const gaussPipeline = device.createRenderPipeline({
        layout: "auto",
        vertex: { module: gaussMod, entryPoint: "vs_main" },
        fragment: { module: gaussMod, entryPoint: "fs_main", targets: [{ format }] },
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

    let offW = 0, offH = 0, canvasTex = null, snapTex = null, blurTex0 = null, blurTex1 = null;
    const ensureTargets = (w, h) => {
        if (canvasTex && offW === w && offH === h) return;
        for (const t of [canvasTex, snapTex, blurTex0, blurTex1]) if (t) t.destroy();
        offW = w; offH = h;
        const usageRT = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
        canvasTex = device.createTexture({ size: [w, h], format, usage: usageRT });
        snapTex = device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
        blurTex0 = device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        blurTex1 = device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    };

    const shapeBg = device.createBindGroup({
        layout: shapePipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: { buffer: cmdBuf } },
        ],
    });

    return {
        destroy() { device.destroy(); },
        render(view, count, w, h, dpr, darkMode, composite = null) {
            ensureTargets(canvas.width, canvas.height);
            device.queue.writeBuffer(uniformBuf, 0, new Float32Array([w, h, dpr, 0]));
            if (count > 0) {
                device.queue.writeBuffer(cmdBuf, 0, view.subarray(0, count * FLOATS_PER_CMD));
            }

            const clear = composite ? { r: 0, g: 0, b: 0, a: 0 } : darkMode ? { r: 0.013, g: 0.013, b: 0.027, a: 1 } : { r: 0.87, g: 0.89, b: 0.92, a: 1 };
            const enc = device.createCommandEncoder();
            let cleared = false;

            for (let i = 0; i < count; i++) {
                const base = i * FLOATS_PER_CMD;
                const kind = view[base + 23];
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
                    if (composite?.source) {
                        device.queue.copyExternalImageToTexture(
                            { source: composite.source }, { texture: snapTex, premultipliedAlpha: true }, [offW, offH]);
                    } else {
                        enc.copyTextureToTexture({ texture: canvasTex }, { texture: snapTex }, [offW, offH]);
                    }
                    let sampleView = snapTex.createView();
                    const blurSigma = view[base + 16] * dpr;
                    if (blurSigma > 0.25) {
                        device.queue.writeBuffer(blurHUniform, 0, new Float32Array([1, 0, blurSigma, 0]));
                        device.queue.writeBuffer(blurVUniform, 0, new Float32Array([0, 1, blurSigma, 0]));
                        const bgH = device.createBindGroup({
                            layout: gaussPipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: { buffer: blurHUniform } },
                                { binding: 1, resource: snapTex.createView() },
                                { binding: 2, resource: sampler },
                            ],
                        });
                        const pH = enc.beginRenderPass({
                            colorAttachments: [{ view: blurTex0.createView(), loadOp: "clear", storeOp: "store", clearValue: clear }],
                        });
                        pH.setPipeline(gaussPipeline);
                        pH.setBindGroup(0, bgH);
                        pH.draw(3, 1, 0, 0);
                        pH.end();

                        const bgV = device.createBindGroup({
                            layout: gaussPipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: { buffer: blurVUniform } },
                                { binding: 1, resource: blurTex0.createView() },
                                { binding: 2, resource: sampler },
                            ],
                        });
                        const pV = enc.beginRenderPass({
                            colorAttachments: [{ view: blurTex1.createView(), loadOp: "clear", storeOp: "store", clearValue: clear }],
                        });
                        pV.setPipeline(gaussPipeline);
                        pV.setBindGroup(0, bgV);
                        pV.draw(3, 1, 0, 0);
                        pV.end();
                        sampleView = blurTex1.createView();
                    }

                    const bdBg = device.createBindGroup({
                        layout: backdropPipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: { buffer: uniformBuf } },
                            { binding: 1, resource: sampleView },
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

export async function mountMosaicWeb(canvas, wasmUrl = "../build/mosaic_web.wasm", instance = null) {
    if (!instance) {
        const resp = await fetch(wasmUrl);
        const bytes = await resp.arrayBuffer();
        ({ instance } = await WebAssembly.instantiate(bytes, {}));
    }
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
                const x = view[o + 0], y = view[o + 1], cw = view[o + 2], ch = view[o + 3];
                const r = Math.round(Math.pow(Math.max(0, view[o + 4]), 1 / 2.2) * 255);
                const g = Math.round(Math.pow(Math.max(0, view[o + 5]), 1 / 2.2) * 255);
                const b = Math.round(Math.pow(Math.max(0, view[o + 6]), 1 / 2.2) * 255);
                const a = view[o + 7];
                const rad = view[o + 12];
                const kind = view[o + 23];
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
