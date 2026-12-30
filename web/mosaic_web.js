// WebGPU passes of the browser renderer: batched boxes and the glass of backdrops, which a canvas
// cannot bend. Both draw to a transparent canvas that the renderer lays over its own.

import { BOX_FLOATS, MAX_BOXES } from "./mosaic_gpu_contract.js";
export { BOX_FLOATS, MAX_BOXES };

const QUAD_WGSL = /* wgsl */ `
fn quad_corner(vi: u32) -> vec2f {
    let right = vi == 1u || vi == 2u || vi == 4u;
    let bottom = vi == 2u || vi == 4u || vi == 5u;
    return select(vec2f(0.0), vec2f(1.0), vec2<bool>(right, bottom));
}

fn pnorm(v: vec2f, n: f32) -> f32 {
    if (abs(n - 2.0) < 1e-4) { return length(v); }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}
`;

const BOX_WGSL = /* wgsl */ `${QUAD_WGSL}
@group(0) @binding(0) var<uniform> viewport: vec4f;
// Colors are encoded sRGB like the canvas that takes them, and not premultiplied.
struct Box { rect: vec4f, fill: vec4f, stroke: vec4f, geom: vec4f };
@group(0) @binding(1) var<storage, read> boxes: array<Box>;

struct VsOut {
    @builtin(position) pos: vec4f,
    @location(0) world: vec2f,
    @location(1) @interpolate(flat) index: u32,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) index: u32) -> VsOut {
    let rect = boxes[index].rect;
    let world = rect.xy - vec2f(1.0) + quad_corner(vi) * (rect.zw + vec2f(2.0));
    let ndc = world / viewport.xy * 2.0 - vec2f(1.0);
    return VsOut(vec4f(ndc.x, -ndc.y, 0.0, 1.0), world, index);
}

fn distance_to(p: vec2f, half: vec2f, geom: vec4f) -> f32 {
    if (geom.z > 0.5) {
        let h = max(half, vec2f(1e-4));
        let k0 = length(p / h);
        return select(k0 * (k0 - 1.0) / max(length(p / (h * h)), 1e-5), -min(h.x, h.y), k0 < 1e-5);
    }
    let r = min(geom.x, min(half.x, half.y));
    let q = abs(p) - half + vec2f(r);
    return pnorm(max(q, vec2f(0.0)), max(geom.y, 2.0)) - r + min(max(q.x, q.y), 0.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
    let b = boxes[in.index];
    let half = b.rect.zw * 0.5;
    let d = distance_to(in.world - b.rect.xy - half, half, b.geom);
    let aa = max(fwidth(d), 1e-4);
    let fill = b.fill.a * clamp(0.5 - d / aa, 0.0, 1.0);
    let width = b.geom.w;
    let band = abs(d + width * 0.5) - width * 0.5;
    let stroke = select(0.0, b.stroke.a * clamp(0.5 - band / aa, 0.0, 1.0), width > 0.0);
    return vec4f(b.fill.rgb * fill, fill) * (1.0 - stroke) + vec4f(b.stroke.rgb * stroke, stroke);
}
`;

const FULLSCREEN_WGSL = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
    return vec4f(f32((vi & 1u) << 2u) - 1.0, f32((vi & 2u) << 1u) - 1.0, 0.0, 1.0);
}
`;

// The texture decodes sRGB. Multiply by alpha before averaging, so clear pixels have no color.
const REDUCE_WGSL = /* wgsl */ `${FULLSCREEN_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: vec4f; // (size of a block)

@fragment
fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let size = i32(params.x);
    let last = vec2i(textureDimensions(source)) - vec2i(1);
    let origin = vec2i(pos.xy) * size;
    var sum = vec4f(0.0);
    for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) {
            let c = textureLoad(source, min(origin + vec2i(x, y), last), 0);
            sum += vec4f(c.rgb * c.a, c.a);
        }
    }
    return sum / f32(size * size);
}
`;

const BLUR_WGSL = /* wgsl */ `${FULLSCREEN_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: vec4f; // (axis, sigma in texels)

@fragment
fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let last = vec2i(textureDimensions(source)) - vec2i(1);
    let at = vec2i(pos.xy);
    let axis = vec2i(params.xy);
    let sigma = max(params.z, 1e-3);
    let radius = min(i32(ceil(3.0 * sigma)), 24);
    var sum = textureLoad(source, at, 0);
    var total = 1.0;
    for (var i = 1; i <= radius; i++) {
        let weight = exp(-f32(i * i) / (2.0 * sigma * sigma));
        sum += weight * (textureLoad(source, clamp(at + axis * i, vec2i(0), last), 0)
            + textureLoad(source, clamp(at - axis * i, vec2i(0), last), 0));
        total += 2.0 * weight;
    }
    return sum / total;
}
`;

// Port of packages/mosaic_render_wgpu/shaders/backdrop.wgsl without its clip, which the canvas
// applies, and of the tangent aberration in sampling.wgsl. See the original for the reasoning.
const GLASS_WGSL = /* wgsl */ `${QUAD_WGSL}
const GLOSS_EXP_MIN = 3.0;
const GLOSS_EXP_MAX = 10.0;
const SPOT_PENUMBRA = 0.25;
const DISPERSION_SPREAD = 0.25;
const PI = 3.14159265;

struct Params {
    bounds: vec4f,       // center, half size
    radii: vec4f,        // top left, top right, bottom right, bottom left
    exps: vec4f,
    rotation: vec4f,     // cos, sin, reduction of the source, device pixel ratio
    transform: vec4f,    // scale, translation, kernel strength
    refraction: vec4f,   // bezel, thickness, index, profile
    displacement: vec4f, // amplitude, width, power, kind
    lighting: vec4f,     // lights, gloss, dispersion, kernel
    viewport: vec4f,
    lights: array<vec4f, 16>,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var linear_clamp: sampler;

struct VsOut { @builtin(position) pos: vec4f, @location(0) world: vec2f };

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VsOut {
    let c = abs(params.rotation.x);
    let s = abs(params.rotation.y);
    let pad = 1.0 / params.rotation.w;
    let extent = vec2f(c * params.bounds.z + s * params.bounds.w,
        s * params.bounds.z + c * params.bounds.w) + vec2f(pad);
    let world = params.bounds.xy + (quad_corner(vi) * 2.0 - 1.0) * extent;
    let ndc = world / params.viewport.xy * 2.0 - vec2f(1.0);
    return VsOut(vec4f(ndc.x, -ndc.y, 0.0, 1.0), world);
}

// Distance to the outline, and its outward normal.
fn field_grad(p: vec2f, half: vec2f) -> vec3f {
    let right = p.x >= 0.0;
    let below = p.y >= 0.0;
    let corner = select(select(0, 1, right), select(3, 2, right), below);
    let r = min(params.radii[corner], min(half.x, half.y));
    let n = params.exps[corner];
    let q = abs(p) - half + vec2f(r);
    let m = max(q, vec2f(0.0));
    var raw: f32;
    var g: vec2f;
    if (m.x > 0.0 && m.y > 0.0) {
        if (abs(n - 2.0) < 1e-4) {
            raw = length(m) - r;
            g = m / max(length(m), 1e-6);
        } else {
            let e = select(0.0, 0.5, n < 1.0);
            let norm = pnorm(m, n);
            raw = norm - r;
            g = pow(max(norm, 1e-6), 1.0 - n) * pow(max(m, vec2f(e)), vec2f(n - 1.0));
        }
    } else {
        raw = (m.x + m.y) - r + min(max(q.x, q.y), 0.0);
        let sideways = m.x > 0.0 || (m.y <= 0.0 && q.x > q.y);
        g = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), sideways);
    }
    let len = max(length(g), 1e-6);
    return vec3f(raw / len, g / len * vec2f(select(-1.0, 1.0, right), select(-1.0, 1.0, below)));
}

fn snell_deflection_tan(incident_tan: f32, incident_sin: f32, index: f32) -> f32 {
    let refracted_sin = incident_sin / max(index, 1.0001);
    let refracted_tan = refracted_sin / sqrt(max(1.0 - refracted_sin * refracted_sin, 1e-6));
    return (incident_tan - refracted_tan) / max(1.0 + incident_tan * refracted_tan, 1e-6);
}

fn sample_backdrop(logical: vec2f) -> vec4f {
    let texel = logical * params.rotation.w / params.rotation.z;
    return textureSampleLevel(source, linear_clamp, texel / vec2f(textureDimensions(source)), 0.0);
}

fn profile_slope(x: f32, preset: f32) -> f32 {
    var derivative = 2.0 * (1.0 - x);
    if (preset > 1.5 && preset < 2.5) { derivative = 2.0 * x; }
    if (preset >= 2.5) { derivative = PI * cos(PI * x); }
    if (preset >= 3.5) {
        let v = clamp(1.0 - x, 0.0, 0.999);
        let root = max(1.0 - v * v * v * v, 0.0);
        derivative = v * v * v / max(sqrt(root) * sqrt(sqrt(root)), 0.001);
    }
    if (preset >= 4.5) { derivative = -derivative; }
    return derivative;
}

// Height of the cove lens and the smooth dome over the bezel.
fn surface_height(x: f32) -> f32 {
    if (params.refraction.w < 6.5) {
        return 1.0 - x * x * (3.0 - 2.0 * x) - (6.0 / 34.0) * pow(max(1.0 - x / (12.0 / 44.0), 0.0), 3.0);
    }
    return 1.0 - (1.0 - x) * (1.0 - x) * (1.0 - x) * (1.0 - x);
}

fn light_falloff(dist: f32, reach: f32) -> f32 {
    let r2 = reach * reach;
    if (r2 <= 1e-7) { return 0.0; }
    let x = clamp(1.0 - (dist * dist) / r2, 0.0, 1.0);
    return x * x;
}

fn spot_attenuation(cos_angle: f32, cos_cone: f32) -> f32 {
    let inner = cos_cone + (1.0 - cos_cone) * SPOT_PENUMBRA;
    let t = clamp((cos_angle - cos_cone) / max(inner - cos_cone, 1e-6), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

fn spread_lobe(n_dot_l: f32, sin_spread: f32) -> f32 {
    let cos_spread = sqrt(max(1.0 - sin_spread * sin_spread, 0.0));
    if (n_dot_l >= cos_spread) { return 1.0; }
    return n_dot_l * cos_spread + sqrt(max(1.0 - n_dot_l * n_dot_l, 0.0)) * sin_spread;
}

fn wrap_window(alpha: f32, wrap: f32, falloff: f32) -> f32 {
    let extent = clamp(wrap, 0.0, 1.0) * PI;
    let core = extent * (1.0 - clamp(falloff, 0.0, 1.0));
    if (alpha <= core) { return 1.0; }
    return light_falloff(alpha - core, extent - core);
}

fn lit_by(i: u32, world: vec2f, normal: vec2f, slope: f32, plateau: f32) -> vec3f {
    let a = params.lights[i * 4u];
    let b = params.lights[i * 4u + 1u];
    let energy = params.lights[i * 4u + 2u];
    let shape = params.lights[i * 4u + 3u];
    var light_dir = b.xyz;
    var attenuation = 1.0;
    if (a.w < 0.5 || a.w > 1.5) {
        light_dir = normalize(a.xyz - vec3f(world, 0.0));
        if (a.w > 1.5) {
            attenuation = spot_attenuation(dot(-light_dir, normalize(vec3f(b.xy, 0.0) - a.xyz)), b.z);
        }
        if (b.w > 0.0) { attenuation *= light_falloff(distance(a.xy, world), b.w); }
    }
    let cos_tilt = inverseSqrt(slope * slope + 1.0);
    let sin_tilt = slope * cos_tilt;
    let cos_elev = length(light_dir.xy);
    let az = select(1.0, dot(normal, light_dir.xy / max(cos_elev, 1e-5)), cos_elev > 1e-5);
    var n_dot_l = sin_tilt * cos_elev * az + cos_tilt * light_dir.z;
    var window = 1.0;
    if (energy.w >= 0.0) {
        let facing = select(1.0, -1.0, cos_elev > 1e-5 && sin_tilt < 0.0);
        n_dot_l = abs(sin_tilt) * cos_elev + cos_tilt * light_dir.z;
        window = mix(wrap_window(acos(clamp(az * facing, -1.0, 1.0)), energy.w, shape.y), 1.0, plateau);
    }
    n_dot_l = mix(n_dot_l, light_dir.z, plateau);
    let exponent = exp2(mix(GLOSS_EXP_MIN, GLOSS_EXP_MAX, params.lighting.y));
    let spec = pow(max(spread_lobe(n_dot_l, shape.x), 1e-4), exponent) * window;
    return energy.rgb * spec * attenuation;
}

fn encode(c: vec3f) -> vec3f {
    let v = clamp(c, vec3f(0.0), vec3f(1.0));
    return select(1.055 * pow(v, vec3f(1.0 / 2.4)) - 0.055, v * 12.92, v <= vec3f(0.0031308));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
    let center = params.bounds.xy;
    let half = params.bounds.zw;
    let c = params.rotation.x;
    let s = params.rotation.y;
    let rel = in.world - center;
    let field = field_grad(vec2f(c * rel.x + s * rel.y, -s * rel.x + c * rel.y), half);
    let d = field.x;
    let normal = vec2f(c * field.y - s * field.z, s * field.y + c * field.z);
    let aa = 1.0 / params.rotation.w;
    let mask = clamp(0.5 - d / aa, 0.0, 1.0);
    if (mask <= 0.0) { discard; }

    let bezel = params.refraction.x;
    let thickness = params.refraction.y;
    let index = params.refraction.z;
    let profile = params.refraction.w;
    let in_bezel = bezel > 0.0 && d <= aa && d >= -bezel;
    let bz = max(bezel, 1e-5);
    let dx = 0.5 * aa / bz;
    let x = clamp(-d / bz, dx, 1.0);
    var slope = 0.0;
    if (in_bezel) {
        if (profile > 5.5) {
            let eps = max(1.0 / 1024.0, dx);
            slope = (surface_height(clamp(x + eps, 0.0, 1.0)) - surface_height(clamp(x - eps, 0.0, 1.0))) / (2.0 * eps);
        } else {
            slope = 0.5 * (profile_slope(clamp(x - 0.5 * dx, dx, 1.0), profile)
                + profile_slope(clamp(x + 0.5 * dx, dx, 1.0), profile));
        }
        slope *= thickness / bz;
    }

    var offset = vec2f(0.0);
    if (params.displacement.x > 0.0 && params.displacement.w > 0.5) {
        let toward = select(normal, -normal, params.displacement.w < 1.5);
        let raw = toward * pow(clamp(1.0 + d / max(params.displacement.y, 1e-4), 0.0, 1.0),
            max(params.displacement.z, 0.01));
        offset = raw / max(length(raw), 1.0) * params.displacement.x;
    }
    let base = center + (rel - params.transform.yz) / max(params.transform.x, 1e-5) + offset;

    var bend = vec2f(0.0);
    var color = vec4f(0.0);
    let dispersion = params.lighting.z;
    if (in_bezel) {
        let incident_tan = abs(slope);
        let incident_sin = incident_tan * inverseSqrt(1.0 + incident_tan * incident_tan);
        let fade = smoothstep(0.0, aa, -d) * smoothstep(0.0, aa, d + bezel);
        let toward = -normal * (thickness * sign(slope) * fade);
        bend = toward * snell_deflection_tan(incident_tan, incident_sin, index);
        color = sample_backdrop(base + bend);
        if (dispersion > 0.0) {
            let delta = (index - 1.0) * dispersion * DISPERSION_SPREAD;
            let red = sample_backdrop(base + toward * snell_deflection_tan(incident_tan, incident_sin, max(index - delta, 1.0001)));
            let blue = sample_backdrop(base + toward * snell_deflection_tan(incident_tan, incident_sin, index + delta));
            let alpha = max((red.a + color.a + blue.a) / 3.0, max(red.r, max(color.g, blue.b)));
            color = vec4f(red.r, color.g, blue.b, clamp(alpha, 0.0, 1.0));
        }
    } else {
        color = sample_backdrop(base);
    }
    if (params.lighting.w > 0.5 && (in_bezel || profile < 0.5)) {
        let shift = vec2f(-normal.y, normal.x) * params.transform.w;
        let red = sample_backdrop(base + bend + shift);
        let green = sample_backdrop(base + bend);
        let blue = sample_backdrop(base + bend - shift);
        let split = vec4f(red.r, green.g, blue.b, max(red.a, max(green.a, blue.a)));
        color = select(split, mix(color, split, smoothstep(0.0, aa, bezel)), profile > 0.5);
    }
    if (bezel > 0.0) {
        let plateau = smoothstep(0.8, 1.0, x);
        var lit = vec3f(0.0);
        for (var i = 0u; i < u32(params.lighting.x); i++) {
            lit += lit_by(i, in.world, normal, slope, plateau);
        }
        color = vec4f(color.rgb + lit, color.a);
    }
    // The canvas below blends encoded colors.
    return vec4f(encode(color.rgb / max(color.a, 1e-5)) * color.a, color.a) * mask;
}
`;

export const GLASS_FLOATS = 100;

/** How much smaller the source of a blur is, and the blur left for it, like the native renderer. */
export function blurLevel(sigma) {
    const reduction = sigma > 28 ? 8 : sigma > 12 ? 4 : sigma > 4 ? 2 : 1;
    return { reduction, sigma: sigma > 0.25 ? sigma / reduction : 0 };
}

/** Uniforms of GLASS_WGSL for a decoded backdrop. Stages that `unsupported` lists are left out. */
export function packBackdrop(s, width, height, dpr) {
    const [x, y, w, h] = s.rect, { amplitude, width: reach, power, kind } = s.displacement;
    const out = new Float32Array(GLASS_FLOATS);
    out.set([
        x + w / 2, y + h / 2, w / 2, h / 2, ...s.radii, ...s.exps,
        Math.cos(s.rotation), Math.sin(s.rotation), blurLevel(s.sigma * dpr).reduction, dpr,
        Math.max(s.scale, 0.05), ...s.translate, s.kernel.kind === 1 ? s.kernel.strength : 0,
        Math.max(s.bezel, 0), Math.max(s.thickness, 0), Math.max(s.index, 1.0001), s.profile > 7 ? 1 : s.profile,
        Math.max(amplitude, 0), Math.max(reach, 0.001), Math.max(power, 0.01), kind > 2 ? 0 : kind,
        Math.min(s.lights.length, 4), Math.min(1, Math.max(0, s.gloss)),
        Math.min(1, Math.max(0, s.dispersion)), s.kernel.kind === 1 ? 1 : 0,
        width, height, 0, 0, ...s.lights.slice(0, 4).flat(),
    ]);
    return out;
}

export async function initWebGpu(canvas, onLost = () => {}) {
    const gpu = globalThis.navigator?.gpu, adapter = await gpu?.requestAdapter();
    const context = adapter && canvas.getContext("webgpu");
    if (!context) return null;
    const device = await adapter.requestDevice();
    const format = gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "premultiplied" });

    const buffer = (size, usage) => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    function pipeline(code, target) {
        const module = device.createShaderModule({ code });
        return device.createRenderPipeline({
            layout: "auto", vertex: { module }, fragment: { module, targets: [target] },
        });
    }
    const boxPipeline = pipeline(BOX_WGSL, { format, blend: { color: over, alpha: over } });
    const reducePipeline = pipeline(REDUCE_WGSL, { format: "rgba16float" });
    const blurPipeline = pipeline(BLUR_WGSL, { format: "rgba16float" });
    const glassPipeline = pipeline(GLASS_WGSL, { format });
    const linear = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const viewport = buffer(16, GPUBufferUsage.UNIFORM), boxes = buffer(MAX_BOXES * BOX_FLOATS * 4, GPUBufferUsage.STORAGE);
    const glass = buffer(GLASS_FLOATS * 4, GPUBufferUsage.UNIFORM);
    const reduce = buffer(16, GPUBufferUsage.UNIFORM), across = buffer(16, GPUBufferUsage.UNIFORM), down = buffer(16, GPUBufferUsage.UNIFORM);

    const bind = (target, ...resources) => device.createBindGroup({
        layout: target.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })),
    });
    const boxGroup = bind(boxPipeline, { buffer: viewport }, { buffer: boxes });

    function pass(encoder, view, target, group, vertices, instances = 1) {
        const p = encoder.beginRenderPass({
            colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        });
        p.setPipeline(target);
        p.setBindGroup(0, group);
        p.draw(vertices, instances);
        p.end();
    }

    let snapshot = null, uploaded = null, blurred = null;
    const levels = new Map();
    function resize() {
        const { width, height } = canvas;
        if (snapshot?.width === width && snapshot.height === height) return;
        snapshot?.destroy();
        for (const textures of levels.values()) for (const t of textures) t.destroy();
        levels.clear();
        uploaded = blurred = null;
        snapshot = device.createTexture({
            size: [width, height], format: "rgba8unorm-srgb",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
    }
    function level(reduction) {
        if (!levels.has(reduction)) levels.set(reduction, [0, 1].map(() => device.createTexture({
            size: [Math.max(1, Math.ceil(canvas.width / reduction)), Math.max(1, Math.ceil(canvas.height / reduction))],
            format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
        })));
        return levels.get(reduction);
    }

    let lost = false;
    device.lost.then(() => {
        if (lost) return;
        lost = true;
        onLost();
    });
    return {
        kind: "webgpu",
        capabilities: { quadBatches: false, easedRim: false },
        isLost() { return lost; },
        dispose() { lost = true; device.destroy(); },
        resize(w, h, dpr) {
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
        },
        uploadQuadBatch() {},
        drawQuadBatch() {},
        releaseQuadBatch() {},
        drawBoxes(data, width, height, dpr) {
            const count = data.length / BOX_FLOATS;
            device.queue.writeBuffer(viewport, 0, new Float32Array([width, height, 0, 0]));
            device.queue.writeBuffer(boxes, 0, data, 0, count * BOX_FLOATS);
            const encoder = device.createCommandEncoder();
            pass(encoder, context.getCurrentTexture().createView(), boxPipeline, boxGroup, 6, count);
            device.queue.submit([encoder.finish()]);
        },
        /**
         * Draws `source` through the glass of the decoded backdrop `s`. Sources with the same
         * `stamp` have the same content, and are neither uploaded nor blurred twice in a row.
         */
        drawBackdrop(s, source, { stamp }, width, height, dpr) {
            resize();
            if (uploaded !== stamp) {
                device.queue.copyExternalImageToTexture({ source }, { texture: snapshot }, [canvas.width, canvas.height]);
                uploaded = stamp;
                blurred = null;
            }
            const { reduction, sigma } = blurLevel(s.sigma * dpr), [a, b] = level(reduction);
            const encoder = device.createCommandEncoder(), key = `${reduction} ${sigma}`;
            if (blurred !== key) {
                device.queue.writeBuffer(reduce, 0, new Float32Array([reduction, 0, 0, 0]));
                pass(encoder, a.createView(), reducePipeline, bind(reducePipeline, snapshot.createView(), { buffer: reduce }), 3);
                if (sigma) {
                    device.queue.writeBuffer(across, 0, new Float32Array([1, 0, sigma, 0]));
                    device.queue.writeBuffer(down, 0, new Float32Array([0, 1, sigma, 0]));
                    pass(encoder, b.createView(), blurPipeline, bind(blurPipeline, a.createView(), { buffer: across }), 3);
                    pass(encoder, a.createView(), blurPipeline, bind(blurPipeline, b.createView(), { buffer: down }), 3);
                }
                blurred = key;
            }
            device.queue.writeBuffer(glass, 0, packBackdrop(s, width, height, dpr));
            pass(encoder, context.getCurrentTexture().createView(), glassPipeline,
                bind(glassPipeline, { buffer: glass }, a.createView(), linear), 6);
            device.queue.submit([encoder.finish()]);
        },
    };
}
