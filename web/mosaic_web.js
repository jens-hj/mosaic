// WebGPU renderers. The resident engine draws whole frames on the canvas of the page, see
// mosaic_gpu_contract.js. The blitting driver only has batched boxes, retained batches of lit quads,
// and the glass of backdrops, which a canvas cannot bend. It draws them to a transparent canvas that
// the renderer lays over its own. Everything blends premultiplied, encoded sRGB.

import {
    BOX_FLOATS, CLIP_WORDS, COVER, GLASS, ITEMS, ITEM_WORDS, MAX_BOXES, PAGE_HEIGHT, PAGE_SLOTS, PAGE_WIDTH,
    PAINT, PAINTED, QUADS, QUAD_FLOATS, SCRATCH_HEIGHT, SCRATCH_WIDTH, SurfacePool, pageSize,
} from "./mosaic_gpu_contract.js";
import { MAX_GROUPS } from "./mosaic_paint.js";
export { BOX_FLOATS, MAX_BOXES };

/** Texels that a blur looks at to each side at most. */
export const BLUR_TAPS = 24;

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

const ENCODE_WGSL = /* wgsl */ `
fn encode(c: vec3f) -> vec3f {
    let v = clamp(c, vec3f(0.0), vec3f(1.0));
    return select(1.055 * pow(v, vec3f(1.0 / 2.4)) - 0.055, v * 12.92, v <= vec3f(0.0031308));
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
@group(0) @binding(1) var<uniform> params: vec4f; // (size of a block, last texel)

@fragment
fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let size = i32(params.x);
    let last = vec2i(params.yz);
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
@group(0) @binding(1) var<uniform> params: vec4f; // (1 for down, sigma in texels, last texel)

@fragment
fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let last = vec2i(params.zw);
    let at = vec2i(pos.xy);
    let axis = select(vec2i(1, 0), vec2i(0, 1), params.x > 0.5);
    let sigma = max(params.y, 1e-3);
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
const GLASS_PARAMS = /* wgsl */ `
const GLOSS_EXP_MIN = 3.0;
const GLOSS_EXP_MAX = 10.0;
const SPOT_PENUMBRA = 0.25;
const DISPERSION_SPREAD = 0.25;
const RIM_TAPS = 16.0;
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
    viewport: vec4f,     // size, softening of the rim
    lights: array<vec4f, 16>,
};
`;
const GLASS_BODY = /* wgsl */ `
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
    let texel = clamp(logical * params.rotation.w / params.rotation.z - region.xy, vec2f(0.5), region.zw - vec2f(0.5));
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

// Slope of the glass at the depth \`x\` of the bezel, where a pixel is \`2 * dx\` deep.
fn slope_at(x: f32, dx: f32) -> f32 {
    let profile = params.refraction.w;
    if (profile > 5.5) {
        let eps = max(1.0 / 1024.0, dx);
        return (surface_height(clamp(x + eps, 0.0, 1.0)) - surface_height(clamp(x - eps, 0.0, 1.0))) / (2.0 * eps);
    }
    return 0.5 * (profile_slope(clamp(x - 0.5 * dx, dx, 1.0), profile)
        + profile_slope(clamp(x + 0.5 * dx, dx, 1.0), profile));
}

// How far the glass bends the view toward the middle at the distance \`d\` with a softened rim, for
// red, green and blue.
fn eased_bend(d: f32, bezel: f32, delta: f32) -> vec3f {
    let thickness = params.refraction.y;
    let index = params.refraction.z;
    let dx = min(0.5 / (params.rotation.w * bezel), 1.0);
    let slope = slope_at(clamp(length(vec2f(d, params.viewport.z)) / bezel, dx, 1.0), dx) * thickness / bezel;
    let t = abs(slope);
    let s = t * inverseSqrt(1.0 + t * t);
    return thickness * sign(slope) * vec3f(snell_deflection_tan(t, s, max(index - delta, 1.0001)),
        snell_deflection_tan(t, s, index), snell_deflection_tan(t, s, index + delta));
}

fn rim_sample(at: vec2f, normal: vec2f, bend: vec3f, delta: f32) -> vec4f {
    let green = sample_backdrop(at - normal * bend.y);
    if (delta <= 0.0) { return green; }
    let red = sample_backdrop(at - normal * bend.x);
    let blue = sample_backdrop(at - normal * bend.z);
    return vec4f(red.r, green.g, blue.b, (red.a + green.a + blue.a) / 3.0);
}

// The bend changes so fast at the rim that a pixel there covers a line of many texels. Average it.
fn eased_rim(base: vec2f, normal: vec2f, d: f32, bezel: f32, delta: f32) -> vec4f {
    let aa = 1.0 / params.rotation.w;
    let fade = smoothstep(0.0, aa, d + bezel);
    let travel = abs(eased_bend(d + 0.5 * aa, bezel, delta) - eased_bend(d - 0.5 * aa, bezel, delta)) * fade;
    let texels = (max(travel.x, max(travel.y, travel.z)) + aa / max(params.transform.x, 1e-5)) * params.rotation.w / params.rotation.z;
    let taps = i32(clamp(ceil(texels), 1.0, RIM_TAPS));
    var color: vec4f;
    if (taps == 1) {
        // Most of the rim bends so evenly that its one tap is in the middle of the pixel.
        color = rim_sample(base, normal, eased_bend(d, bezel, delta) * fade, delta);
    } else {
        var sum = vec4f(0.0);
        for (var i = 0; i < taps; i++) {
            let along = aa * ((f32(i) + 0.5) / f32(taps) - 0.5);
            let at = base + normal * (along / max(params.transform.x, 1e-5));
            sum += rim_sample(at, normal, eased_bend(d + along, bezel, delta) * fade, delta);
        }
        color = sum / f32(taps);
    }
    return vec4f(color.rgb, clamp(max(color.a, max(color.r, max(color.g, color.b))), 0.0, 1.0));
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

    // A dome stands upright at its outline, where the picture would race by and break into steps.
    // A softened rim holds the last pixels to one angle, so its bend needs no fade there.
    let ease = params.viewport.z;
    let eased = ease > 0.0;
    let bezel = select(params.refraction.x, min(params.refraction.x, min(half.x, half.y)), eased);
    let thickness = params.refraction.y;
    let index = params.refraction.z;
    let profile = params.refraction.w;
    let in_bezel = bezel > 0.0 && d <= aa && d >= -bezel;
    let bz = max(bezel, 1e-5);
    let dx = 0.5 * aa / bz;
    let x = clamp(select(-d, length(vec2f(d, ease)), eased) / bz, dx, 1.0);
    var slope = 0.0;
    if (in_bezel) {
        slope = slope_at(x, dx) * (thickness / bz);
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
        let fade = select(smoothstep(0.0, aa, -d), 1.0, eased) * smoothstep(0.0, aa, d + bezel);
        let toward = -normal * (thickness * sign(slope) * fade);
        bend = toward * snell_deflection_tan(incident_tan, incident_sin, index);
        let delta = (index - 1.0) * dispersion * DISPERSION_SPREAD;
        if (eased) {
            color = eased_rim(base, normal, d, bezel, delta);
        } else {
            color = sample_backdrop(base + bend);
        }
        if (dispersion > 0.0 && !eased) {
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
    return vec4f(encode(color.rgb / max(color.a, 1e-5)) * color.a, color.a) * (mask * clipping(in.pos.xy));
}
`;
const UNCLIPPED = "fn clipping(at: vec2f) -> f32 { return 1.0; }";

export const GLASS_WGSL = /* wgsl */ `${QUAD_WGSL}${ENCODE_WGSL}${GLASS_PARAMS}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var linear_clamp: sampler;
@group(0) @binding(3) var<uniform> region: vec4f; // origin and size of the source, in its texels
${UNCLIPPED}
${GLASS_BODY}`;

// Tesserae after concept 7: bevelled, tilted, lit by one lamp, and flying in and out by their phase.
// Everything is in pixels from the origin of the batch. See web/ABI.md for the instances.
const TILES = /* wgsl */ `
const TAU = 6.2831853;
const FLIGHT = 0.34;     // part of the progress that one quad takes
const HALO = 14.0;

// The numbers of the record in their order, then the pixel ratio and the size of the viewport.
struct Draw {
    bounds: vec4f,
    place: vec4f,        // origin, light
    light_color: vec4f,
    grout: vec4f,
    timing: vec4f,       // height of the light, ambient, time, progress
    surface: vec4f,      // bevel, gloss, shadow offset
    view: vec4f,         // bloom, pixel ratio, viewport
};

struct Quad {
    @location(0) top: vec4f,
    @location(1) bottom: vec4f,
    @location(2) pose: vec4f, // tilt, phase, mix
    @location(3) color: vec4f,
};
struct VsOut {
    @builtin(position) pos: vec4f,
    @location(0) at: vec2f,
    @location(1) @interpolate(flat) top: vec4f,
    @location(2) @interpolate(flat) bottom: vec4f,
    @location(3) @interpolate(flat) pose: vec4f,  // tilt, metal, height in the air
    @location(4) @interpolate(flat) color: vec4f,
    @location(5) @interpolate(flat) inner: f32,   // half of the shorter side
};

fn hash(v: vec2f) -> f32 {
    var p = fract(v * vec2f(0.1031, 0.1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
}
fn noise(p: vec2f) -> f32 {
    let i = floor(p);
    let u = fract(p);
    let f = u * u * (3.0 - 2.0 * u);
    return mix(mix(hash(i), hash(i + vec2f(1.0, 0.0)), f.x),
        mix(hash(i + vec2f(0.0, 1.0)), hash(i + vec2f(1.0)), f.x), f.y);
}
// Slope of a worn surface, in the grain of the noise.
fn wear(p: vec2f, grain: f32) -> vec2f {
    return vec2f(noise((p + vec2f(1.0, 0.0)) * grain), noise((p + vec2f(0.0, 1.0)) * grain)) - noise(p * grain);
}

fn key_color() -> vec3f { return draw.light_color.rgb * draw.light_color.a; }
fn lamp(p: vec2f) -> vec3f { return vec3f(draw.place.zw - p, max(draw.timing.x, 1.0)); }
fn reach_of(to_light: vec3f) -> f32 {
    return 1.0 / (1.0 + dot(to_light.xy, to_light.xy) / (4.0 * to_light.z * to_light.z));
}
fn clip_pos(p: vec2f) -> vec4f {
    let ndc = (p + draw.place.xy) / draw.view.zw * 2.0 - vec2f(1.0);
    return vec4f(ndc.x, -ndc.y, 0.0, 1.0);
}
// Coverage of the bounds, which need not end on whole pixels.
fn within(in: VsOut) -> f32 {
    let half = draw.bounds.zw * 0.5;
    let q = abs(in.at + draw.place.xy - draw.bounds.xy - half) - half;
    return clamp(0.5 - max(q.x, q.y) * draw.view.y, 0.0, 1.0) * clipping(in.pos.xy);
}
fn highlight(n: vec3f, to_light: vec3f, metal: f32) -> f32 {
    let h = normalize(normalize(to_light) + vec3f(0.0, 0.0, 1.0));
    return pow(max(dot(n, h), 0.0), mix(110.0, 70.0, metal) * exp2(4.0 * clamp(draw.surface.y, 0.0, 1.0) - 2.0));
}

// Lays quad \`q\` where it is at this progress, with room for \`pad\` pixels of softness around it.
fn lay(vi: u32, q: Quad, pad: f32, shadow: bool) -> VsOut {
    let phase = clamp(q.pose.z, 0.0, 1.0);
    let t = clamp((draw.timing.w - phase * (1.0 - FLIGHT)) / FLIGHT, 0.0, 1.0);
    let z = 1.0 - t * t * (3.0 - 2.0 * t);
    let m = (q.top.xy + q.top.zw + q.bottom.xy + q.bottom.zw) * 0.25;
    let lift = 46.0 * z;
    var to = m - vec2f(0.0, 0.4 * lift);
    if (shadow) { to = m + draw.surface.zw - lamp(m).xy / lamp(m).z * lift; }
    // Only what flies depends on the time, so that a finished picture stands still.
    let turn = (q.pose.x + 0.15 * sin(6.0 * draw.timing.z + phase * TAU)) * z;
    let c = cos(turn) * (1.0 + 0.7 * z);
    let s = sin(turn) * (1.0 + 0.7 * z);
    let rot = mat2x2f(c, s, -s, c);
    let a = to + rot * (q.top.xy - m);
    let b = to + rot * (q.top.zw - m);
    let e = to + rot * (q.bottom.xy - m);
    let f = to + rot * (q.bottom.zw - m);
    let lo = min(min(a, b), min(e, f)) - vec2f(pad);
    let hi = max(max(a, b), max(e, f)) + vec2f(pad);
    let at = mix(lo, hi, quad_corner(vi));
    let color = vec4f(q.color.rgb, q.color.a * min(3.0 * t, 1.0));
    let inner = 0.25 * min(distance(a + f, b + e), distance(a + b, e + f));
    let pos = select(vec4f(0.0, 0.0, 0.0, 1.0), clip_pos(at), color.a > 0.0);
    return VsOut(pos, at, vec4f(a, b), vec4f(e, f), vec4f(q.pose.xy, q.pose.w, z), color, inner);
}

// Outward lean of the bevels at \`at\`, and the distance to the nearest side, positive inside.
fn facet(in: VsOut, bevel: f32) -> vec3f {
    let p = array<vec2f, 4>(in.top.xy, in.top.zw, in.bottom.xy, in.bottom.zw);
    let u = p[2] - p[0];
    let v = p[3] - p[1];
    let winding = select(-1.0, 1.0, u.x * v.y - u.y * v.x >= 0.0);
    var inside = 1e4;
    var lean = vec2f(0.0);
    for (var i = 0u; i < 4u; i++) {
        let side = p[(i + 1u) & 3u] - p[i];
        let len = length(side);
        if (len < 1e-4) { continue; }
        let n = vec2f(side.y, -side.x) * (winding / len);
        let d = dot(p[i] - in.at, n);
        inside = min(inside, d);
        if (bevel > 0.0) { lean += n * clamp(1.0 - d / bevel, 0.0, 1.0); }
    }
    return vec3f(lean, inside);
}

@vertex
fn vs_ground(@builtin(vertex_index) vi: u32) -> VsOut {
    let pad = vec2f(1.0 / draw.view.y);
    let at = draw.bounds.xy - draw.place.xy - pad + quad_corner(vi) * (draw.bounds.zw + 2.0 * pad);
    return VsOut(clip_pos(at), at, vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0), 0.0);
}
@fragment
fn fs_ground(in: VsOut) -> @location(0) vec4f {
    return vec4f(encode(draw.grout.rgb), 1.0) * (draw.grout.a * within(in));
}

fn shadow_blur() -> f32 { return max(length(draw.surface.zw), 1.0); }
@vertex
fn vs_shadow(@builtin(vertex_index) vi: u32, q: Quad) -> VsOut { return lay(vi, q, shadow_blur(), true); }
@fragment
fn fs_shadow(in: VsOut) -> @location(0) vec4f {
    let soft = shadow_blur() * (1.0 + 2.0 * in.pose.w);
    let dark = 0.62 * in.color.a * smoothstep(-0.5 * soft, 0.5 * soft, facet(in, 0.0).z);
    return vec4f(0.0, 0.0, 0.0, dark * within(in));
}

@vertex
fn vs_quad(@builtin(vertex_index) vi: u32, q: Quad) -> VsOut { return lay(vi, q, 1.0 / draw.view.y, false); }
@fragment
fn fs_quad(in: VsOut) -> @location(0) vec4f {
    let bevel = min(max(draw.surface.x, 0.0), 0.5 * in.inner);
    let relief = min(max(draw.surface.x, 0.0), 1.0);
    let side = facet(in, bevel);
    let alpha = in.color.a * clamp(side.z * draw.view.y + 0.5, 0.0, 1.0) * within(in);
    if (alpha <= 0.0) { discard; }
    let metal = clamp(in.pose.z, 0.0, 1.0);
    let n = normalize(vec3f(0.62 * in.pose.xy + 0.85 * side.xy - relief * mix(0.24, 0.75, metal) * wear(in.at, 0.34), 1.0));
    let to_light = lamp(in.at);
    let near = reach_of(to_light);
    let key = key_color();
    let warm = mix(vec3f(1.0), key, 0.6);
    let diffuse = max(dot(n, normalize(to_light)), 0.0);
    let shine = highlight(n, to_light, metal) * min(2.0 * draw.surface.y, 1.0);
    let soft = pow(diffuse, 14.0) * min(2.0 * draw.surface.y, 1.0);
    // A faint lamp from the right gives the shaded side an edge.
    let rim = pow(max(dot(n, normalize(normalize(vec3f(0.78, -0.42, 0.3)) + vec3f(0.0, 0.0, 1.0))), 0.0), 26.0);
    let sky = smoothstep(-0.35, 0.45, 0.3 * n.x - n.y);
    let ambient = draw.timing.y / 0.35;
    let base = in.color.rgb;
    let ceramic = base * (ambient * (0.17 + 0.15 * sky) + 1.25 * diffuse * near * warm)
        + (0.55 * key + 2.4 * base) * (0.75 * shine + 0.07 * soft) * near;
    let gold = base * (ambient * (0.24 + 0.4 * sky * sky) + 0.72 * diffuse * near * warm)
        + (0.75 * base * warm + 0.25 * key) * (1.9 * shine + 0.52 * soft) * near + 0.3 * base * rim;
    var lit = mix(ceramic, gold, metal) + 0.05 * rim * vec3f(1.0, 0.42, 0.38) + 0.75 * base * in.pose.w * near;
    lit *= mix(1.0, 0.82 + 0.18 * smoothstep(0.0, 1.6, side.z), relief);
    return vec4f(encode(lit), 1.0) * alpha;
}

// Light that the brightest quads throw over their neighbors.
@vertex
fn vs_halo(@builtin(vertex_index) vi: u32, q: Quad) -> VsOut {
    var out = lay(vi, q, HALO, false);
    let m = (out.top.xy + out.top.zw + out.bottom.xy + out.bottom.zw) * 0.25;
    let to_light = lamp(m);
    let n = normalize(vec3f(0.62 * q.pose.xy, 1.0));
    let shine = highlight(n, to_light, q.pose.w) * reach_of(to_light) * min(2.0 * draw.surface.y, 1.0);
    out.color.a *= shine * clamp(draw.view.x, 0.0, 1.0);
    if (out.color.a < 0.002) { out.pos = vec4f(0.0, 0.0, 0.0, 1.0); }
    return out;
}
@fragment
fn fs_halo(in: VsOut) -> @location(0) vec4f {
    let fall = clamp(1.0 + min(facet(in, 0.0).z, 0.0) / HALO, 0.0, 1.0);
    let glow = clamp(mix(key_color(), in.color.rgb, 0.4) * (0.3 * in.color.a * fall * fall), vec3f(0.0), vec3f(1.0));
    return vec4f(glow, max(glow.r, max(glow.g, glow.b))) * within(in);
}
`;

export const QUAD_BATCH_WGSL = /* wgsl */ `${QUAD_WGSL}${ENCODE_WGSL}${TILES}
@group(0) @binding(0) var<uniform> draw: Draw;
${UNCLIPPED}
`;

export const GLASS_FLOATS = 100;
export const QUAD_DRAW_FLOATS = 28;

/** Uniforms of QUAD_BATCH_WGSL for a decoded draw. */
export function packQuadDraw(s, width, height, dpr) {
    return new Float32Array([
        ...s.bounds, ...s.origin, ...s.lightPos, ...s.lightColor, ...s.groutColor,
        s.lightHeight, s.ambient, s.time, s.progress, s.bevel, s.gloss, ...s.shadowOffset,
        s.bloom, dpr, width, height,
    ]);
}

/** Largest reduction of a blur. Crops start on its grid, so that a crop averages the same blocks. */
const CELL = 8;

/**
 * `crop` grown to whole blocks, within a source of `width` by `height`. It is never empty: glass
 * that looks past the source sees its edge, so that much stays.
 */
export function alignCrop(crop, width, height) {
    const span = (at, size, limit) => {
        const start = Math.min(Math.max(0, Math.floor(at / CELL)), Math.ceil(limit / CELL) - 1) * CELL;
        return [start, Math.min(limit, Math.max(start + CELL, Math.ceil((at + size) / CELL) * CELL)) - start];
    };
    const [x, w] = span(crop.x, crop.width, width), [y, h] = span(crop.y, crop.height, height);
    return { x, y, width: w, height: h };
}

/** How much smaller the source of a blur is, and the blur left for it, like the native renderer. */
export function blurLevel(sigma) {
    const reduction = sigma > 28 ? 8 : sigma > 12 ? 4 : sigma > 4 ? 2 : 1;
    return { reduction, sigma: sigma > 0.25 ? sigma / reduction : 0 };
}

/** Writes the weights of a blur by `sigma` texels to `out`: what the sum is multiplied with, then those of its taps. Returns how many. */
export function blurWeights(sigma, out) {
    const radius = Math.min(Math.ceil(3 * sigma), BLUR_TAPS);
    let total = 1;
    for (let i = 1; i <= radius; i++) total += 2 * (out[i] = Math.exp(-i * i / (2 * sigma * sigma)));
    out[0] = 1 / total;
    return radius;
}

/** Uniforms of GLASS_WGSL for a decoded backdrop. Stages that `unsupported` lists are left out. */
export function packBackdrop(s, width, height, dpr, out = new Float32Array(GLASS_FLOATS)) {
    const [x, y, w, h] = s.rect, { amplitude, width: reach, power, kind } = s.displacement;
    out.fill(0);
    out.set([
        x + w / 2, y + h / 2, w / 2, h / 2, ...s.radii, ...s.exps,
        Math.cos(s.rotation), Math.sin(s.rotation), blurLevel(s.sigma * dpr).reduction, dpr,
        Math.max(s.scale, 0.05), ...s.translate, s.kernel.kind === 1 ? s.kernel.strength : 0,
        Math.max(s.bezel, 0), Math.max(s.thickness, 0), Math.max(s.index, 1.0001), s.profile > 7 ? 1 : s.profile,
        Math.max(amplitude, 0), Math.max(reach, 0.001), Math.max(power, 0.01), kind > 2 ? 0 : kind,
        Math.min(s.lights.length, 4), Math.min(1, Math.max(0, s.gloss)),
        Math.min(1, Math.max(0, s.dispersion)), s.kernel.kind === 1 ? 1 : 0,
        width, height, Math.max(s.easePx || 0, 0), 0, ...s.lights.slice(0, 4).flat(),
    ]);
    return out;
}

/** A device, with the context of `canvas` and the format that it likes, or null without WebGPU. */
async function findDevice(canvas) {
    const gpu = globalThis.navigator?.gpu, adapter = await gpu?.requestAdapter();
    const context = adapter && canvas.getContext("webgpu");
    return context ? { context, device: await adapter.requestDevice(), format: gpu.getPreferredCanvasFormat() } : null;
}

/**
 * Null without WebGPU, or when this browser refuses one of the pipelines. `found` is the device of
 * someone who looked for it on this canvas before.
 */
export async function initWebGpu(canvas, onLost = () => {}, found = null) {
    found ??= await findDevice(canvas);
    if (!found) return null;
    const { context, device, format } = found;
    context.configure({ device, format, alphaMode: "premultiplied" });
    device.pushErrorScope("validation");

    const buffer = (size, usage) => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, blend = { color: over, alpha: over };
    function pipeline(code, target) {
        const module = device.createShaderModule({ code });
        return device.createRenderPipeline({
            layout: "auto", vertex: { module }, fragment: { module, targets: [target] },
        });
    }
    const boxPipeline = pipeline(BOX_WGSL, { format, blend });
    const reducePipeline = pipeline(REDUCE_WGSL, { format: "rgba16float" });
    const blurPipeline = pipeline(BLUR_WGSL, { format: "rgba16float" });
    const glassPipeline = pipeline(GLASS_WGSL, { format });
    const linear = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const uniform = size => buffer(size, GPUBufferUsage.UNIFORM);
    const viewport = uniform(16), boxes = buffer(MAX_BOXES * BOX_FLOATS * 4, GPUBufferUsage.STORAGE);
    const glass = uniform(GLASS_FLOATS * 4), region = uniform(16);
    const reduce = uniform(16), across = uniform(16), down = uniform(16), quadDraw = uniform(QUAD_DRAW_FLOATS * 4);

    const quadLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
    ] });
    const quadModule = device.createShaderModule({ code: QUAD_BATCH_WGSL });
    const [ground, shadow, relief, halo] = ["ground", "shadow", "quad", "halo"].map(name => device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [quadLayout] }),
        vertex: { module: quadModule, entryPoint: `vs_${name}`, buffers: name === "ground" ? [] : [{
            arrayStride: QUAD_FLOATS * 4, stepMode: "instance",
            attributes: [0, 1, 2, 3].map(i => ({ shaderLocation: i, offset: 16 * i, format: "float32x4" })),
        }] },
        fragment: { module: quadModule, entryPoint: `fs_${name}`, targets: [{ format, blend }] },
    }));

    const entries = resources => resources.map((resource, binding) => ({ binding, resource }));
    const bind = (target, ...resources) => device.createBindGroup({
        layout: target.getBindGroupLayout(0), entries: entries(resources),
    });
    const boxGroup = bind(boxPipeline, { buffer: viewport }, { buffer: boxes });
    const quadGroup = device.createBindGroup({ layout: quadLayout, entries: entries([{ buffer: quadDraw }]) });
    if (await device.popErrorScope()) {
        device.destroy();
        return null;
    }

    /** Left, top, width and height of the canvas pixels that a box covers, or null if there are none. */
    function visible([x, y, w, h], dpr) {
        const left = Math.max(0, Math.floor(x * dpr)), top = Math.max(0, Math.floor(y * dpr));
        const width = Math.min(canvas.width, Math.ceil((x + w) * dpr)) - left, height = Math.min(canvas.height, Math.ceil((y + h) * dpr)) - top;
        return width > 0 && height > 0 ? [left, top, width, height] : null;
    }
    /** Clears `view`, then draws each of `steps`: a pipeline, its group, vertices, instances and their buffer. */
    function pass(encoder, view, steps, extent, area = extent && [0, 0, ...extent]) {
        const p = encoder.beginRenderPass({
            colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        });
        if (area) p.setScissorRect(...area);
        for (const [target, group, vertices, instances = 1, data] of steps) {
            p.setPipeline(target);
            p.setBindGroup(0, group);
            if (data) p.setVertexBuffer(0, data);
            p.draw(vertices, instances);
        }
        p.end();
    }
    /** Draws `steps` on the canvas after what `encoder` already does. */
    function show(steps, encoder = device.createCommandEncoder(), area) {
        pass(encoder, context.getCurrentTexture().createView(), steps, null, area);
        device.queue.submit([encoder.finish()]);
    }

    // The textures grow to the largest crop, and start over when the canvas changes its size.
    // `held` is the crop that `snapshot` has, and `blurred` the filter that its level went through.
    let snapshot = null, held = null, blurred = null;
    const levels = new Map(), batches = new Map();
    function freeTextures() {
        snapshot?.destroy();
        for (const textures of levels.values()) for (const t of textures) t.destroy();
        levels.clear();
        snapshot = held = blurred = null;
    }
    function reserve({ width, height }) {
        if (snapshot && snapshot.width >= width && snapshot.height >= height) return;
        const grown = (need, had = 0, limit) => Math.min(limit, Math.max(had, Math.ceil(need / 64) * 64));
        const size = [grown(width, snapshot?.width, canvas.width), grown(height, snapshot?.height, canvas.height)];
        freeTextures();
        snapshot = device.createTexture({
            size, format: "rgba8unorm-srgb",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
    }
    function level(reduction) {
        if (!levels.has(reduction)) levels.set(reduction, [0, 1].map(() => device.createTexture({
            size: [Math.ceil(snapshot.width / reduction), Math.ceil(snapshot.height / reduction)],
            format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
        })));
        return levels.get(reduction);
    }
    const holds = (crop, stamp) => held?.stamp === stamp && crop.x >= held.x && crop.y >= held.y &&
        crop.x + crop.width <= held.x + held.width && crop.y + crop.height <= held.y + held.height;

    let lost = false;
    device.lost.then(() => {
        if (lost) return;
        lost = true;
        onLost();
    });
    return {
        kind: "webgpu", canvas,
        capabilities: { surfaces: false, contours: false, lightSpill: false, quadBatches: true, easedRim: true, croppedBackdrops: true },
        isLost() { return lost; },
        dispose() {
            lost = true;
            batches.clear();
            device.destroy();
        },
        resize(w, h, dpr) {
            if (canvas.width === w && canvas.height === h) return;
            canvas.width = w;
            canvas.height = h;
            freeTextures();
        },
        uploadQuadBatch(id, revision, instances, count) {
            const old = batches.get(id);
            if (old?.revision === revision) return;
            old?.data?.destroy();
            const data = count ? buffer(count * QUAD_FLOATS * 4, GPUBufferUsage.VERTEX) : null;
            if (data) device.queue.writeBuffer(data, 0, instances, 0, count * QUAD_FLOATS);
            batches.set(id, { revision, count, data });
        },
        /** Leaves the canvas clear when it does not have this revision of the batch. */
        drawQuadBatch(s, width, height, dpr) {
            const batch = batches.get(s.id), steps = [], area = visible(s.bounds, dpr);
            if (area && batch?.revision === s.revision) {
                device.queue.writeBuffer(quadDraw, 0, packQuadDraw(s, width, height, dpr));
                const quads = target => [target, quadGroup, 6, batch.count, batch.data];
                if (s.groutColor[3] > 0) steps.push([ground, quadGroup, 6]);
                if (batch.data) {
                    if (s.shadowOffset.some(Boolean)) steps.push(quads(shadow));
                    steps.push(quads(relief));
                    if (s.bloom > 0) steps.push(quads(halo));
                }
            }
            show(steps, undefined, area);
        },
        releaseQuadBatch(id) {
            batches.get(id)?.data?.destroy();
            batches.delete(id);
        },
        drawBoxes(data, width, height, dpr) {
            const count = data.length / BOX_FLOATS;
            device.queue.writeBuffer(viewport, 0, new Float32Array([width, height, 0, 0]));
            device.queue.writeBuffer(boxes, 0, data, 0, count * BOX_FLOATS);
            show([[boxPipeline, boxGroup, 6, count]]);
        },
        /**
         * Draws `source` through the glass of the decoded backdrop `s`, which only looks at `crop`.
         * Sources with the same `stamp` have the same content, and are neither uploaded nor blurred
         * twice in a row while one crop holds the next.
         */
        drawBackdrop(s, source, crop, width, height, dpr) {
            const wanted = alignCrop(crop, canvas.width, canvas.height);
            if (!holds(wanted, crop.stamp)) {
                reserve(wanted);
                device.queue.copyExternalImageToTexture({ source, origin: [wanted.x, wanted.y] },
                    { texture: snapshot }, [wanted.width, wanted.height]);
                held = { ...wanted, stamp: crop.stamp };
                blurred = null;
            }
            const { reduction, sigma } = blurLevel(s.sigma * dpr), [a, b] = level(reduction);
            const encoder = device.createCommandEncoder(), key = `${reduction} ${sigma}`;
            const extent = [Math.ceil(held.width / reduction), Math.ceil(held.height / reduction)];
            if (blurred !== key) {
                const write = (target, ...values) => device.queue.writeBuffer(target, 0, new Float32Array(values));
                write(reduce, reduction, held.width - 1, held.height - 1, 0);
                pass(encoder, a.createView(), [[reducePipeline, bind(reducePipeline, snapshot.createView(), { buffer: reduce }), 3]], extent);
                if (sigma) {
                    const last = extent.map(n => n - 1);
                    write(across, 0, sigma, ...last);
                    write(down, 1, sigma, ...last);
                    pass(encoder, b.createView(), [[blurPipeline, bind(blurPipeline, a.createView(), { buffer: across }), 3]], extent);
                    pass(encoder, a.createView(), [[blurPipeline, bind(blurPipeline, b.createView(), { buffer: down }), 3]], extent);
                }
                blurred = key;
            }
            device.queue.writeBuffer(glass, 0, packBackdrop(s, width, height, dpr));
            device.queue.writeBuffer(region, 0, new Float32Array([held.x / reduction, held.y / reduction, ...extent]));
            show([[glassPipeline, bind(glassPipeline, { buffer: glass }, a.createView(), linear, { buffer: region }), 6]], encoder);
        },
    };
}

// ---- resident engine ----

const constants = (prefix, values) => Object.entries(values).map(([name, value]) => `const ${prefix}${name} = ${value};\n`).join("");

// What the items of a frame are made of, and how much of a pixel outlines and clips leave.
const COVERED = /* wgsl */ `${QUAD_WGSL}
struct Globals { extent: vec2f, dpr: f32, items: f32 };
@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var<storage, read> words: array<vec4f>;

fn along(at: f32, reach: f32) -> f32 { return clamp(min(at + 0.5, reach) - max(at - 0.5, -reach), 0.0, 1.0); }
fn outline_distance(p: vec2f, h: vec2f, radii: vec4f, exps: vec4f) -> f32 {
    let corner = select(select(3, 2, p.x >= 0.0), select(0, 1, p.x >= 0.0), p.y < 0.0);
    let r = min(radii[corner], min(h.x, h.y));
    let n = exps[corner];
    let q = abs(p) - h + r;
    let m = max(q, vec2f(0.0));
    if (m.x > 0.0 && m.y > 0.0 && abs(n - 2.0) > 1e-4) {
        let norm = pnorm(m, n);
        let g = pow(max(norm, 1e-6), 1.0 - n) * pow(max(m, vec2f(select(0.0, 0.5, n < 1.0))), vec2f(n - 1.0));
        return (norm - r) / max(length(g), 1e-6);
    }
    return length(m) - r + min(max(q.x, q.y), 0.0);
}
fn band(d: f32, half: f32) -> f32 {
    if (half > 0.0) { return clamp(0.5 - d + half, 0.0, 1.0) - clamp(0.5 - d - half, 0.0, 1.0); }
    return clamp(0.5 - d, 0.0, 1.0);
}
fn in_box(p: vec2f, h: vec2f, radii: vec4f, exps: vec4f, half: f32) -> f32 {
    if (half <= 0.0 && all(radii == vec4f(0.0))) { return along(p.x, h.x) * along(p.y, h.y); }
    return band(outline_distance(p, h, radii, exps), half);
}
fn ellipse_distance(p: vec2f, size: vec2f) -> f32 {
    let h = max(size, vec2f(1e-4));
    let k = length(p / h);
    return select(k * (k - 1.0) / max(length(p / (h * h)), 1e-5), -min(h.x, h.y), k < 1e-5);
}
fn turned(p: vec2f, cs: vec2f) -> vec2f { return vec2f(dot(p, cs), dot(p, vec2f(-cs.y, cs.x))); }
fn clipped_by(at: vec2f, first: i32, count: i32) -> f32 {
    var left = 1.0;
    for (var i = first; i < first + count * ${CLIP_WORDS}; i += ${CLIP_WORDS}) {
        let box = words[i];
        let turn = words[i + 3];
        let inside = in_box(turned(at - box.xy, turn.xy), box.zw, words[i + 1], words[i + 2], 0.0);
        left *= select(inside, 1.0 - inside, turn.z > 0.5);
    }
    return left;
}
`;

const SLOTS = Array.from({ length: PAGE_SLOTS }, (_, i) => i);
const ITEM = /* wgsl */ `${COVERED}${constants("COVER_", COVER)}
${SLOTS.map(i => `@group(1) @binding(${i}) var page${i}: texture_2d<f32>;`).join("\n")}
@group(1) @binding(${PAGE_SLOTS}) var picture: texture_2d<f32>;
@group(1) @binding(${PAGE_SLOTS + 1}) var linear_clamp: sampler;

struct Item {
    @builtin(position) pos: vec4f,
    @location(0) @interpolate(flat) how: vec4i,
    @location(1) @interpolate(flat) a: vec4f,
    @location(2) @interpolate(flat) b: vec4f,
    @location(3) @interpolate(flat) c: vec4f,
    @location(4) @interpolate(flat) d: vec4f,
    @location(5) @interpolate(flat) color: vec4f,
    @location(6) @interpolate(flat) more: vec4f,
};
@vertex
fn vs_item(@builtin(vertex_index) vi: u32, @builtin(instance_index) index: u32) -> Item {
    let i = i32(globals.items) + i32(index) * ${ITEM_WORDS};
    let quad = words[i];
    let at = mix(quad.xy, quad.zw, quad_corner(vi)) / globals.extent * 2.0 - 1.0;
    return Item(vec4f(at.x, -at.y, 0.0, 1.0), vec4i(words[i + 1]), words[i + 2], words[i + 3], words[i + 4],
        words[i + 5], words[i + 6], words[i + 7]);
}

fn texel(slot: i32, at: vec2i) -> vec4f {
    ${SLOTS.slice(1).map(i => `if (slot == ${i}) { return textureLoad(page${i}, at, 0); }`).join("\n    ")}
    return textureLoad(page0, at, 0);
}
fn filtered(slot: i32, texels: vec2f) -> f32 {
    let at = texels / vec2f(${PAGE_WIDTH}.0, ${PAGE_HEIGHT}.0);
    ${SLOTS.slice(1).map(i => `if (slot == ${i}) { return textureSampleLevel(page${i}, linear_clamp, at, 0.0).r; }`).join("\n    ")}
    return textureSampleLevel(page0, linear_clamp, at, 0.0).r;
}
// Leaves out the rows and columns that the sprite does without.
fn in_sprite(in: Item) -> vec2i {
    let at = vec2i(in.pos.xy) - vec2i(in.a.xy);
    let cut = vec2i(in.b.zw);
    return vec2i(in.b.xy) + select(max(cut, at - vec2i(in.a.zw)), at, at < cut);
}
fn clipped(in: Item) -> f32 {
    if (in.how.w == 0) { return 1.0; }
    return clipped_by(in.pos.xy, in.how.z, in.how.w);
}
fn covered(in: Item) -> f32 {
    var cover = 1.0;
    if (in.how.x == COVER_MASK) {
        cover = texel(in.how.y, in_sprite(in)).r;
    } else if (in.how.x == COVER_SMOOTH) {
        let far = (in.pos.xy - in.a.xy) * in.c.x;
        let at = select(far, max(in.b.zw, far - in.a.zw), far > in.b.zw);
        cover = filtered(in.how.y, in.b.xy + clamp(at, vec2f(0.5), in.c.yz - 0.5));
    } else if (in.how.x == COVER_ROUND) {
        cover = in_box(turned(in.pos.xy - in.a.xy, in.d.xy), in.a.zw, in.b, in.c, in.d.z);
    } else if (in.how.x == COVER_ELLIPSE) {
        cover = band(ellipse_distance(turned(in.pos.xy - in.a.xy, in.d.xy), in.a.zw), in.d.z);
    }
    return cover * clipped(in);
}
`;

const PLAIN_WGSL = /* wgsl */ `${ITEM}
fn box_distance(p: vec2f, size: vec2f, shape: vec4f) -> f32 {
    if (shape.z > 0.5) { return ellipse_distance(p, size); }
    let r = min(shape.x, min(size.x, size.y));
    let q = abs(p) - size + r;
    return pnorm(max(q, vec2f(0.0)), max(shape.y, 2.0)) - r + min(max(q.x, q.y), 0.0);
}
@fragment
fn fs_main(in: Item) -> @location(0) vec4f {
    var d = 0.0;
    if (in.how.x == COVER_BOX) { d = box_distance(in.pos.xy - in.a.xy, in.a.zw, in.b); }
    // Derivatives are only defined where all pixels of a quad come by.
    let aa = max(fwidth(d), 1e-4);
    if (in.how.x == COVER_BOX) {
        let rim = abs(d + in.b.w * 0.5) - in.b.w * 0.5;
        let stroke = select(0.0, in.more.a * clamp(0.5 - rim / aa, 0.0, 1.0), in.b.w > 0.0);
        let fill = in.color.a * clamp(0.5 - d / aa, 0.0, 1.0);
        let color = vec4f(in.color.rgb * fill, fill) * (1.0 - stroke) + vec4f(in.more.rgb * stroke, stroke);
        return floor(color * clipped(in) * 255.0 + 0.5) / 255.0;
    }
    if (in.how.x == COVER_COLOR) { return texel(in.how.y, in_sprite(in)) * (in.color.a * clipped(in)); }
    return in.color * covered(in);
}
`;

const DECODE_WGSL = /* wgsl */ `
fn decode(v: vec3f) -> vec3f {
    return select(pow((v + 0.055) / 1.055, vec3f(2.4)), v / 12.92, v <= vec3f(0.04045));
}
`;

// Paints of mosaic_paint.js, see `packPaint` for the words.
const PAINTED_WGSL = /* wgsl */ `${ITEM}${ENCODE_WGSL}${DECODE_WGSL}${constants("PAINT_", PAINT)}
const PI = 3.14159265;

fn from_oklab(c: vec3f) -> vec3f {
    let root = vec3f(c.x + 0.39633778 * c.y + 0.21580376 * c.z, c.x - 0.105561346 * c.y - 0.06385417 * c.z, c.x - 0.08948418 * c.y - 1.2914855 * c.z);
    let v = root * root * root;
    return vec3f(4.0767417 * v.x - 3.3077116 * v.y + 0.23096994 * v.z, -1.268438 * v.x + 2.6097574 * v.y - 0.34131938 * v.z,
        -0.0041960863 * v.x - 0.7034186 * v.y + 1.7076147 * v.z);
}
fn from_space(c: vec3f, space: i32) -> vec3f {
    if (space == 2) { return c; }
    if (space == 3) { return decode(c); }
    if (space == 1) { return from_oklab(vec3f(c.x, c.y * cos(c.z), c.y * sin(c.z))); }
    return from_oklab(c);
}
fn extended(t: f32, mode: i32) -> f32 {
    if (mode == 1) { return fract(t); }
    if (mode == 2) { return 1.0 - abs(1.0 - fract(t * 0.5) * 2.0); }
    return clamp(t, 0.0, 1.0);
}
fn ramp(stops: i32, count: i32, space: i32, t: f32) -> vec4f {
    if (count == 0) { return vec4f(0.0); }
    var next = 0;
    if (t > words[stops + 1].x) {
        next = 1;
        while (next < count && t >= words[stops + 2 * next + 1].x) { next++; }
    }
    let i = stops + 2 * max(next - 1, 0);
    let j = stops + 2 * min(next, count - 1);
    let x = words[i];
    let y = words[j];
    let start = words[i + 1].x;
    let span = words[j + 1].x - start;
    let f = select(0.0, (t - start) / max(span, 1e-6), span > 1e-6);
    let alpha = mix(x.a, y.a, f);
    let some = alpha > 1e-7;
    let wx = select(1.0 - f, (1.0 - f) * x.a / max(alpha, 1e-7), some);
    let wy = select(f, f * y.a / max(alpha, 1e-7), some);
    var color = x.xyz * wx + y.xyz * wy;
    if (space == 1) {
        // Gray has no hue of its own.
        let here = select(x.z, y.z, x.y < 1e-4 && y.y >= 1e-4);
        let there = select(y.z, x.z, y.y < 1e-4 && x.y >= 1e-4);
        var arc = there - here;
        if (arc > PI) { arc -= 2.0 * PI; }
        if (arc < -PI) { arc += 2.0 * PI; }
        color.z = here + arc * f;
    }
    return vec4f(from_space(color, space) * alpha, alpha);
}
fn spline(p: vec4f, q: vec4f, r: vec4f, s: vec4f, t: f32) -> vec4f {
    return 0.5 * (2.0 * q + (r - p) * t + (2.0 * p - 5.0 * q + 4.0 * r - s) * t * t + (3.0 * q - p - 3.0 * r + s) * t * t * t);
}
fn mesh(colors: i32, size: vec2i, space: i32, at: vec2f) -> vec4f {
    let g = clamp(at, vec2f(0.0), vec2f(1.0)) * vec2f(size - 1);
    let f = fract(g);
    let cell = vec2i(floor(g));
    var rows: array<vec4f, 4>;
    for (var j = 0; j < 4; j++) {
        let row = colors + clamp(cell.y + j - 1, 0, size.y - 1) * size.x;
        rows[j] = spline(words[row + max(cell.x - 1, 0)], words[row + cell.x],
            words[row + min(cell.x + 1, size.x - 1)], words[row + min(cell.x + 2, size.x - 1)], f.x);
    }
    let v = spline(rows[0], rows[1], rows[2], rows[3], f.y);
    let alpha = clamp(v.a, 0.0, 1.0);
    let color = select(v.rgb, v.rgb / max(alpha, 1e-7), alpha > 1e-7);
    return vec4f(from_space(color, space) * alpha, alpha);
}
fn blend(below: vec4f, top: vec4f, mode: i32) -> vec4f {
    if (mode == 256) { return vec4f(below.rgb + top.rgb, below.a); }
    if (mode == 512) { return vec4f(below.rgb * (1.0 - top.a + top.rgb), below.a); }
    return top + below * (1.0 - top.a);
}
fn painted(first: i32, count: i32, p: vec2f) -> vec4f {
    var i = first;
    var under = vec4f(0.0);
    var held: array<vec4f, ${MAX_GROUPS}>;
    var depth = 0;
    for (var left = count; left > 0; left--) {
        let op = words[i];
        let at = words[i + 1];
        let how = vec4i(words[i + 2]);
        let code = i32(op.x);
        let stops = i + 3;
        i += 3 + i32(op.w) * select(2, 1, code == PAINT_MESH);
        var one = at;
        if (code == PAINT_PUSH) {
            held[min(depth, ${MAX_GROUPS - 1})] = under;
            depth++;
            under = vec4f(0.0);
            continue;
        }
        if (code == PAINT_POP) {
            one = under;
            depth--;
            under = held[min(depth, ${MAX_GROUPS - 1})];
        } else if (code == PAINT_MESH) {
            one = mesh(stops, how.zw, how.x, (p - at.xy) * at.zw);
        } else if (code != PAINT_SOLID) {
            let v = p - at.xy;
            var t = 0.0;
            if (code == PAINT_LINE) { t = dot(v, at.zw); }
            else if (code == PAINT_RADIAL) { t = length(v * at.zw); }
            else if (code == PAINT_DIAMOND) { t = abs(v.x) * at.z + abs(v.y) * at.w; }
            else if (all(v == vec2f(0.0))) { t = fract(-at.z / (2.0 * PI)); }
            else { t = fract((atan2(v.y, v.x) - at.z) / (2.0 * PI)); }
            one = ramp(stops, i32(op.w), how.x, extended(t, how.y));
        }
        under = blend(under, one * op.z, i32(op.y));
    }
    return under;
}
// The canvas spreads the error of a gradient over 8 by 8 pixels.
fn dither(pos: vec2f) -> f32 {
    let at = vec2u(pos);
    let m = ((at.x & 1u) << 4u) | ((at.x & 2u) << 1u) | ((at.x & 4u) >> 2u) | ((at.y & 1u) << 5u) | ((at.y & 2u) << 2u) | ((at.y & 4u) >> 1u);
    return (f32(m) / 64.0 - 63.0 / 128.0) / 255.0;
}
fn level(v: vec3f) -> vec3f { return clamp(ceil(v * 255.0 - 0.004), vec3f(0.0), vec3f(255.0)) / 255.0; }

@fragment
fn fs_main(in: Item) -> @location(0) vec4f {
    let cover = covered(in);
    if (cover <= 0.0) { return vec4f(0.0); }
    let p = in.pos.xy / globals.dpr;
    let at = i32(in.more.x);
    let op = words[at];
    if (i32(op.x) == PAINT_PICTURE) {
        let place = words[at + 1];
        let uv = words[at + 2];
        let size = words[at + 3];
        if (size.z > 0.5) { return textureLoad(picture, vec2i(in.pos.xy), 0) * (op.z * cover); }
        let q = uv.xy + (turned(p - place.xy, place.zw) * size.xy + 0.5) * uv.zw;
        return textureSampleLevel(picture, linear_clamp, q, 0.0) * (op.z * cover);
    }
    let c = painted(at, i32(in.more.y), p);
    let dense = min(c.rgb, vec3f(c.a));
    let light = c.rgb - dense;
    let color = encode(dense / max(c.a, 1e-7));
    if (in.more.z <= 0.5) {
        return vec4f(clamp(color * c.a + dither(in.pos.xy), vec3f(0.0), vec3f(c.a)), c.a) * cover;
    }
    // Paints that a canvas has no gradient for have whole levels, like the pictures it takes.
    let alpha = level(vec3f(c.a)).x;
    var result = vec4f(floor(level(color) * alpha * 255.0 + 0.5) / 255.0, alpha);
    // Light ends at white before an edge takes its part of it.
    if (max(light.r, max(light.g, light.b)) > 1.0 / 512.0) { result = min(result + vec4f(level(encode(light)), 0.0), vec4f(1.0)); }
    return result * cover;
}
`;

// Copies of a part of a surface, as if nothing were past its last texel.
const FILTER_WGSL = /* wgsl */ `${FULLSCREEN_WGSL}${DECODE_WGSL}
struct Filter {
    part: vec4f, // its first texel, and the last one from there
    axis: vec4f, // direction of a blur, then its taps to each side or the size of a block
    weights: array<vec4f, ${Math.ceil((BLUR_TAPS + 1) / 4)}>,
};
@group(0) @binding(0) var<uniform> params: Filter;
@group(0) @binding(1) var source: texture_2d<f32>;

fn fetch(at: vec2i) -> vec4f {
    return textureLoad(source, vec2i(params.part.xy) + clamp(at, vec2i(0), vec2i(params.part.zw)), 0);
}
fn linear(c: vec4f) -> vec4f { return vec4f(decode(c.rgb / max(c.a, 1e-5)) * c.a, c.a); }

// What clear glass looks at. The target encodes the colors again, and
// decodes them when it is sampled, so they mix as light.
@fragment
fn fs_look(@builtin(position) pos: vec4f) -> @location(0) vec4f { return linear(fetch(vec2i(pos.xy))); }

@fragment
fn fs_shrink(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let size = i32(params.axis.z);
    let at = vec2i(pos.xy) * size;
    var sum = vec4f(0.0);
    for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) { sum += linear(fetch(at + vec2i(x, y))); }
    }
    return sum / f32(size * size);
}

@fragment
fn fs_soften(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let at = vec2i(pos.xy);
    let axis = vec2i(params.axis.xy);
    var sum = fetch(at);
    for (var i = 1; i <= i32(params.axis.z); i++) {
        sum += params.weights[i / 4][i % 4] * (fetch(at + axis * i) + fetch(at - axis * i));
    }
    return sum * params.weights[0].x;
}

@fragment
fn fs_copy(@builtin(position) pos: vec4f) -> @location(0) vec4f { return textureLoad(source, vec2i(pos.xy), 0); }
`;

// Puts sprites from the scratch canvas in a page.
const STAMP_WGSL = /* wgsl */ `${QUAD_WGSL}
struct Move { to: vec4f, start: vec4f }; // place in the page, then in the sheet and size of the page
@group(0) @binding(0) var<storage, read> moves: array<Move>;
@group(0) @binding(1) var sheet: texture_2d<f32>;
struct Sprite { @builtin(position) pos: vec4f, @location(0) @interpolate(flat) shift: vec2i };
@vertex
fn vs_stamp(@builtin(vertex_index) vi: u32, @builtin(instance_index) index: u32) -> Sprite {
    let move_ = moves[index];
    let at = (move_.to.xy + quad_corner(vi) * move_.to.zw) / move_.start.zw * 2.0 - 1.0;
    return Sprite(vec4f(at.x, -at.y, 0.0, 1.0), vec2i(move_.start.xy - move_.to.xy));
}
@fragment
fn fs_color(in: Sprite) -> @location(0) vec4f { return textureLoad(sheet, vec2i(in.pos.xy) + in.shift, 0); }
@fragment
fn fs_cover(in: Sprite) -> @location(0) vec4f { return textureLoad(sheet, vec2i(in.pos.xy) + in.shift, 0).aaaa; }
`;

const CLIPPED_WGSL = "fn clipping(at: vec2f) -> f32 { return clipped_by(at, i32(clips.x), i32(clips.y)); }";
const LENS_WGSL = /* wgsl */ `${COVERED}${ENCODE_WGSL}${GLASS_PARAMS}
@group(1) @binding(0) var<uniform> params: Params;
@group(1) @binding(1) var<uniform> region: vec4f;
@group(1) @binding(2) var<uniform> clips: vec4f;
@group(1) @binding(3) var source: texture_2d<f32>;
@group(1) @binding(4) var linear_clamp: sampler;
${CLIPPED_WGSL}
${GLASS_BODY}`;
const WALL_WGSL = /* wgsl */ `${COVERED}${ENCODE_WGSL}${TILES}
@group(1) @binding(0) var<uniform> draw: Draw;
@group(1) @binding(1) var<uniform> clips: vec4f;
${CLIPPED_WGSL}
`;
/** Shaders of the resident engine, by what they draw. */
export const RESIDENT_WGSL = { plain: PLAIN_WGSL, painted: PAINTED_WGSL, lens: LENS_WGSL, wall: WALL_WGSL, filter: FILTER_WGSL, stamp: STAMP_WGSL };

/** Bytes that dynamic offsets of a uniform have to be a multiple of on any device. */
const ALIGNED = 256;
const SIZES = { rgba8unorm: 4, "rgba8unorm-srgb": 4, rgba16float: 8, r8unorm: 1 };
const OVER = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" }, BLEND = { color: OVER, alpha: OVER };
const vertices = {
    arrayStride: QUAD_FLOATS * 4, stepMode: "instance",
    attributes: [0, 1, 2, 3].map(i => ({ shaderLocation: i, offset: 16 * i, format: "float32x4" })),
};

/** Pipelines and samplers of the resident engine. They do not need the canvas yet. */
function residentParts(device, format) {
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, seen = GPUShaderStage.FRAGMENT;
    const layout = (...entries) => device.createBindGroupLayout({ entries: entries.map((entry, binding) => ({ binding, ...entry })) });
    const moving = (visibility, size) => ({ visibility, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: size } });
    const texture = { visibility: seen, texture: {} }, filtering = { visibility: seen, sampler: {} };
    const layouts = {
        frame: layout({ visibility: both, buffer: { type: "uniform" } }, { visibility: both, buffer: { type: "read-only-storage" } }),
        pages: layout(...SLOTS.map(() => texture), texture, filtering),
        lens: layout(moving(both, GLASS_FLOATS * 4), moving(seen, 16), moving(seen, 16), texture, filtering),
        wall: layout(moving(both, QUAD_DRAW_FLOATS * 4), moving(seen, 16)),
        filter: layout(moving(seen, FILTER_FLOATS * 4), texture),
        stamp: layout({ visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }, texture),
    };
    const modules = Object.fromEntries(Object.entries(RESIDENT_WGSL).map(([name, code]) => [name, device.createShaderModule({ code })]));
    const pipeline = (name, groups, vertexEntry, fragmentEntry, target, blend, buffers = []) => device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: groups.map(group => layouts[group]) }),
        vertex: { module: modules[name], entryPoint: vertexEntry, buffers },
        fragment: { module: modules[name], entryPoint: fragmentEntry, targets: [blend ? { format: target, blend } : { format: target }] },
    });
    const page = "rgba8unorm", copy = (entry, target) => pipeline("filter", ["filter"], "vs_main", entry, target);
    const tiles = name => pipeline("wall", ["frame", "wall"], `vs_${name}`, `fs_${name}`, page, BLEND, [vertices]);
    return {
        layouts,
        linear: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
        plain: pipeline("plain", ["frame", "pages"], "vs_item", "fs_main", page, BLEND),
        painted: pipeline("painted", ["frame", "pages"], "vs_item", "fs_main", page, BLEND),
        lens: pipeline("lens", ["frame", "lens"], "vs_main", "fs_main", page, BLEND),
        shadow: tiles("shadow"), relief: tiles("quad"), halo: tiles("halo"),
        look: copy("fs_look", "rgba8unorm-srgb"), shrink: copy("fs_shrink", "rgba16float"), soften: copy("fs_soften", "rgba16float"),
        present: copy("fs_copy", format),
        colors: pipeline("stamp", ["stamp"], "vs_stamp", "fs_color", "rgba8unorm"),
        covers: pipeline("stamp", ["stamp"], "vs_stamp", "fs_cover", "r8unorm"),
    };
}
const FILTER_FLOATS = 8 + 4 * Math.ceil((BLUR_TAPS + 1) / 4);

/** Resident engine that shows its frames on `context`. */
function createEngine(device, context, parts) {
    const { queue } = device, { layouts, linear } = parts;
    const stats = { framebufferChecks: 0, surfaceBytes: 0 };
    const buffer = (size, usage) => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    const group = (layout, ...resources) => device.createBindGroup({
        layout: layouts[layout], entries: resources.map((resource, binding) => ({ binding, resource })),
    });

    // ---- textures and surfaces ----

    let made = 0;
    function texture(format, width, height, usage) {
        const t = device.createTexture({ size: [width, height], format, usage: usage | GPUTextureUsage.TEXTURE_BINDING });
        return { format, width, height, texture: t, view: t.createView(), id: ++made, groups: new Map() };
    }
    function surface(format, width, height, usage = 0) {
        stats.surfaceBytes += width * height * SIZES[format];
        return texture(format, width, height, GPUTextureUsage.RENDER_ATTACHMENT | usage);
    }
    function drop(old) {
        old.texture.destroy();
        // Expiring a blur target must not invalidate unrelated atlas groups.
        if (old.inPages) pages.clear();
    }
    function discard(old) {
        stats.surfaceBytes -= old.width * old.height * SIZES[old.format];
        drop(old);
    }
    const pool = new SurfacePool(surface, discard);
    const pages = new Map(), nothing = texture("rgba8unorm", 1, 1, GPUTextureUsage.COPY_DST);

    /** Buffers that every frame fills anew. They grow, and the groups with an older one are made again. */
    function growing(usage, size) {
        const it = { buffer: buffer(size, usage), size, age: 0 };
        it.reserve = need => {
            if (need <= it.size) return;
            it.buffer.destroy();
            while (it.size < need) it.size *= 2;
            it.buffer = buffer(it.size, usage);
            it.age++;
        };
        return it;
    }
    const globals = buffer(16, GPUBufferUsage.UNIFORM), numbers = new Float32Array(4);
    const words = growing(GPUBufferUsage.STORAGE, 1 << 16), uniforms = growing(GPUBufferUsage.UNIFORM, 1 << 14);
    let values = new Float32Array(uniforms.size / 4), used = 0, frameGroup = null, wallGroup = null, ages = "";

    /** Room for `count` uniforms of the frame, and where that is in bytes. */
    function room(count) {
        const at = used;
        used += Math.ceil(count * 4 / ALIGNED) * ALIGNED;
        return at;
    }
    const uniform = floats => ({ buffer: uniforms.buffer, size: floats * 4 });
    /** The group of `of` for `layout`, made by `make` when it has none with the uniforms of today. */
    function held(of, layout, make) {
        const old = of.groups.get(layout);
        if (old?.age === uniforms.age) return old.group;
        const fresh = make();
        of.groups.set(layout, { age: uniforms.age, group: fresh });
        return fresh;
    }
    const filterGroup = source => held(source, "filter", () => group("filter", uniform(FILTER_FLOATS), source.view));
    const lensGroup = source => held(source, "lens", () =>
        group("lens", uniform(GLASS_FLOATS), uniform(4), uniform(4), source.view, linear));
    function pageGroup(list, picture) {
        const all = SLOTS.map(i => list[i] ?? nothing), shown = picture ? picture.surface ?? picture : nothing;
        const key = `${all.map(page => page.id)},${shown.id}`;
        if (!pages.has(key)) {
            for (const page of all) page.inPages = true;
            shown.inPages = true;
            pages.set(key, group("pages", ...all.map(page => page.view), shown.view, linear));
        }
        return pages.get(key);
    }

    // ---- sprites ----

    let sheet = null, sheetGroup = null, places = new Float32Array(8 * 64);
    const moving = growing(GPUBufferUsage.STORAGE, places.length * 4);
    const createPage = color => surface(color ? "rgba8unorm" : "r8unorm", ...pageSize(color), GPUTextureUsage.COPY_DST);

    // Copy small batches straight into the atlas. Importing the whole scratch canvas for a
    // changing label can stall the queue even when the requested rectangle is tiny.
    const pixels = new Uint8Array(4 * 65536);
    function writeSprite(data, stride, { from: [left, top], page, x, y, width, height }) {
        const color = page.format === "rgba8unorm";
        let j = 0;
        for (let row = top; row < top + height; row++) {
            const start = 4 * (row * stride + left);
            for (let i = start; i < start + 4 * width; i += 4) {
                const alpha = data[i + 3];
                if (color) {
                    // Canvas gives straight sRGB. Atlas colors are premultiplied.
                    pixels[j++] = Math.round(data[i] * alpha / 255);
                    pixels[j++] = Math.round(data[i + 1] * alpha / 255);
                    pixels[j++] = Math.round(data[i + 2] * alpha / 255);
                }
                pixels[j++] = alpha;
            }
        }
        queue.writeTexture({ texture: page.texture, origin: [x, y] }, pixels.subarray(0, j),
            { bytesPerRow: width * (color ? 4 : 1) }, [width, height]);
    }

    function stamp(source, width, height, moves) {
        if (moves.length <= 32 && width * height <= pixels.length / 4) {
            const { data } = source.getContext("2d").getImageData(0, 0, width, height);
            for (const move of moves) writeSprite(data, width, move);
            return;
        }
        sheet ??= texture("rgba8unorm", SCRATCH_WIDTH, SCRATCH_HEIGHT, GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT);
        // What is premultiplied on the canvas stays exactly as it is.
        queue.copyExternalImageToTexture({ source, origin: [0, 0] }, { texture: sheet.texture, premultipliedAlpha: true }, [width, height]);
        if (places.length < 8 * moves.length) places = new Float32Array(16 * moves.length);
        const age = moving.age, sorted = [...moves].sort((a, b) => a.page.id - b.page.id);
        moving.reserve(places.length * 4);
        if (!sheetGroup || age !== moving.age) sheetGroup = group("stamp", { buffer: moving.buffer }, sheet.view);
        sorted.forEach((move, i) => places.set([move.x, move.y, move.width, move.height, ...move.from, move.page.width, move.page.height], 8 * i));
        queue.writeBuffer(moving.buffer, 0, places, 0, 8 * sorted.length);
        const encoder = device.createCommandEncoder();
        for (let first = 0, last; first < sorted.length; first = last) {
            const { page } = sorted[first];
            for (last = first + 1; sorted[last]?.page === page;) last++;
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: page.view, loadOp: "load", storeOp: "store" }] });
            pass.setPipeline(page.format === "r8unorm" ? parts.covers : parts.colors);
            pass.setBindGroup(0, sheetGroup);
            pass.draw(6, last - first, 0, first);
            pass.end();
        }
        queue.submit([encoder.finish()]);
    }
    function createPicture(width, height, bytes) {
        const picture = texture("rgba8unorm", width, height, GPUTextureUsage.COPY_DST);
        queue.writeTexture({ texture: picture.texture }, bytes, { bytesPerRow: 4 * width }, [width, height]);
        return picture;
    }

    const batches = new Map();
    function releaseQuadBatch(id) {
        batches.get(id)?.data?.destroy();
        batches.delete(id);
    }
    function uploadQuadBatch(id, revision, instances, count) {
        if (batches.get(id)?.revision === revision) return;
        releaseQuadBatch(id);
        const data = count ? buffer(count * QUAD_FLOATS * 4, GPUBufferUsage.VERTEX) : null;
        if (data) queue.writeBuffer(data, 0, instances, 0, count * QUAD_FLOATS);
        batches.set(id, { revision, count, data });
    }

    // ---- frames ----

    let main = null, encoder = null;
    const on = layer => layer ? layer.surface : main;
    const begin = (view, clear) => encoder.beginRenderPass({
        colorAttachments: [clear ? { view, loadOp: "clear", storeOp: "store", clearValue: clear } : { view, loadOp: "load", storeOp: "store" }],
    });
    const CLEAR = [0, 0, 0, 0], weights = new Float32Array(BLUR_TAPS + 1);

    /** Copies what glass looks at, small and blurred if it blurs. */
    function take(snap) {
        const { x, y, reduction, sigma } = snap, blurs = sigma > 0;
        const width = Math.ceil(snap.width / reduction), height = Math.ceil(snap.height / reduction);
        const first = pool.borrow(blurs ? "rgba16float" : "rgba8unorm-srgb", width, height);
        function copy(target, pipeline, input, part, axis, taps) {
            const at = room(FILTER_FLOATS), pass = begin(target.view, CLEAR);
            values.set(part, at / 4);
            values.set(axis, at / 4 + 4);
            if (taps) values.set(taps, at / 4 + 8);
            pass.setScissorRect(0, 0, width, height);
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, filterGroup(input), [at]);
            pass.draw(3);
            pass.end();
        }
        snap.surface = first;
        snap.region = [x / reduction, y / reduction, width, height];
        const part = [x, y, snap.width - 1, snap.height - 1];
        if (!blurs) {
            copy(first, parts.look, on(snap.source), part, CLEAR);
            return;
        }
        copy(first, parts.shrink, on(snap.source), part, [0, 0, reduction, 0]);
        const second = pool.borrow("rgba16float", width, height), radius = blurWeights(sigma, weights);
        const all = [0, 0, width - 1, height - 1];
        copy(second, parts.soften, first, all, [1, 0, radius, 0], weights);
        copy(first, parts.soften, second, all, [0, 1, radius, 0], weights);
        pool.give(second);
    }

    function drawOne(pass, draw, { width, height, dpr }) {
        const { kind, record, area: [left, top, right, bottom] } = draw;
        if (kind === ITEMS || kind === PAINTED) {
            pass.setPipeline(kind === ITEMS ? parts.plain : parts.painted);
            pass.setBindGroup(1, pageGroup(draw.pages, draw.picture));
            pass.draw(6, draw.count, 0, draw.first);
            return;
        }
        const clips = room(4);
        values[clips / 4] = draw.clips;
        values[clips / 4 + 1] = draw.clipCount;
        pass.setScissorRect(left, top, right - left, bottom - top);
        if (kind === GLASS) {
            const at = room(GLASS_FLOATS), region = room(4), { snap } = draw;
            packBackdrop(record, width / dpr, height / dpr, dpr, values.subarray(at / 4, at / 4 + GLASS_FLOATS));
            values.set(snap.region, region / 4);
            pass.setPipeline(parts.lens);
            pass.setBindGroup(1, lensGroup(snap.surface), [at, region, clips]);
            pass.draw(6);
        } else {
            const batch = batches.get(record.id);
            if (batch?.data) {
                const at = room(QUAD_DRAW_FLOATS);
                values.set(packQuadDraw(record, width / dpr, height / dpr, dpr), at / 4);
                pass.setBindGroup(1, wallGroup, [at, clips]);
                pass.setVertexBuffer(0, batch.data);
                for (const step of [record.shadowOffset.some(Boolean) && parts.shadow, parts.relief, record.bloom > 0 && parts.halo]) if (step) {
                    pass.setPipeline(step);
                    pass.draw(6, batch.count);
                }
            }
        }
        pass.setScissorRect(0, 0, width, height);
    }

    /** Makes room for all that a frame may write, as its groups name the buffers. */
    function prepare({ width, height, dpr, wordCount, itemCount, passes }) {
        let count = 1;
        for (const { snaps, draws } of passes) {
            count += 3 * snaps.length;
            for (const { kind } of draws) if (kind === GLASS || kind === QUADS) count += 4;
        }
        uniforms.reserve(count * 2 * ALIGNED);
        words.reserve(16 * (wordCount + itemCount * ITEM_WORDS));
        if (values.length < uniforms.size / 4) values = new Float32Array(uniforms.size / 4);
        const now = `${words.age},${uniforms.age}`;
        if (ages !== now) {
            ages = now;
            frameGroup = group("frame", { buffer: globals }, { buffer: words.buffer });
            wallGroup = group("wall", uniform(QUAD_DRAW_FLOATS), uniform(4));
        }
        used = 0;
        const said = [width, height, dpr, wordCount];
        if (said.some((v, i) => numbers[i] !== Math.fround(v))) {
            numbers.set(said);
            queue.writeBuffer(globals, 0, numbers);
        }
    }

    function render(frame) {
        const { width, height, passes } = frame;
        if (main?.width !== width || main.height !== height) {
            if (main) discard(main);
            main = surface("rgba8unorm", width, height);
        }
        prepare(frame);
        encoder = device.createCommandEncoder();
        for (const { target, clear, snaps, draws } of passes) {
            if (target) target.surface ??= pool.borrow("rgba8unorm", width, height, true);
            for (const snap of snaps) take(snap);
            if (clear || draws.length) {
                const pass = begin(on(target).view, clear);
                pass.setBindGroup(0, frameGroup);
                for (const draw of draws) drawOne(pass, draw, frame);
                pass.end();
            }
            // A layer is only looked at once, by what puts it on the one below.
            for (const { source } of snaps) if (source && source !== target) release(source);
            for (const { picture } of draws) if (picture?.layer) release(picture);
        }
        for (const { snaps } of passes) for (const snap of snaps) {
            pool.give(snap.surface);
            snap.surface = null;
        }
        const pass = begin(context.getCurrentTexture().createView(), CLEAR);
        pass.setPipeline(parts.present);
        pass.setBindGroup(0, filterGroup(main), [room(FILTER_FLOATS)]);
        pass.draw(3);
        pass.end();
        // Everything that the passes read goes ahead of them.
        if (frame.wordCount) queue.writeBuffer(words.buffer, 0, frame.words, 0, 4 * frame.wordCount);
        if (frame.itemCount) queue.writeBuffer(words.buffer, 16 * frame.wordCount, frame.items, 0, 4 * frame.itemCount * ITEM_WORDS);
        queue.writeBuffer(uniforms.buffer, 0, values, 0, used / 4);
        queue.submit([encoder.finish()]);
        encoder = null;
        pool.tidy();
    }
    function release(layer) {
        pool.give(layer.surface);
        layer.surface = null;
    }

    return { stats, render, stamp, createPicture, createPage, dropPage: discard, dropPicture: drop, uploadQuadBatch, releaseQuadBatch };
}

/**
 * Finds out on `canvas`, which nobody sees, whether this browser has WebGPU and takes the shaders.
 * Resolves to null if not, and else to what mosaic_renderer.js opens drivers with. `onLost` gets the
 * engine whose device went. It does not come back.
 */
export async function openWebGpu(canvas, { onLost = () => {} } = {}) {
    const found = await findDevice(canvas);
    if (!found) return null;
    const { device, format } = found;
    device.pushErrorScope("validation");
    const parts = residentParts(device, format);
    if (await device.popErrorScope()) {
        device.destroy();
        return null;
    }
    return {
        resident(target) {
            const context = target.getContext("webgpu");
            if (!context) return null;
            context.configure({ device, format, alphaMode: "premultiplied" });
            let lost = false;
            const engine = {
                kind: "webgpu", canvas: target, ...createEngine(device, context, parts),
                isLost: () => lost,
                dispose() {
                    lost = true;
                    device.destroy();
                },
            };
            device.lost.then(() => {
                if (lost) return;
                lost = true;
                onLost(engine);
            });
            return engine;
        },
        blitting: lost => initWebGpu(canvas, lost, found),
        dispose: () => device.destroy(),
    };
}
