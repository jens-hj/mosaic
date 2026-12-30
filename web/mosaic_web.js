// WebGPU passes of the browser renderer: batched boxes, retained batches of lit quads, and the glass
// of backdrops, which a canvas cannot bend. All draw to a transparent canvas that the renderer lays
// over its own.

import { BOX_FLOATS, MAX_BOXES, QUAD_FLOATS } from "./mosaic_gpu_contract.js";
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
export const GLASS_WGSL = /* wgsl */ `${QUAD_WGSL}${ENCODE_WGSL}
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
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var linear_clamp: sampler;
@group(0) @binding(3) var<uniform> region: vec4f; // origin and size of the source, in its texels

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

// The bend changes so fast at the rim that a pixel there covers a line of many texels. Average it.
fn eased_rim(base: vec2f, normal: vec2f, d: f32, bezel: f32, delta: f32) -> vec4f {
    let aa = 1.0 / params.rotation.w;
    let fade = smoothstep(0.0, aa, d + bezel);
    let travel = abs(eased_bend(d + 0.5 * aa, bezel, delta) - eased_bend(d - 0.5 * aa, bezel, delta)) * fade;
    let texels = (max(travel.x, max(travel.y, travel.z)) + aa / max(params.transform.x, 1e-5)) * params.rotation.w / params.rotation.z;
    let taps = i32(clamp(ceil(texels), 1.0, RIM_TAPS));
    var sum = vec4f(0.0);
    for (var i = 0; i < taps; i++) {
        let along = aa * ((f32(i) + 0.5) / f32(taps) - 0.5);
        let bend = eased_bend(d + along, bezel, delta) * fade;
        let at = base + normal * (along / max(params.transform.x, 1e-5));
        let green = sample_backdrop(at - normal * bend.y);
        if (delta > 0.0) {
            let red = sample_backdrop(at - normal * bend.x);
            let blue = sample_backdrop(at - normal * bend.z);
            sum += vec4f(red.r, green.g, blue.b, (red.a + green.a + blue.a) / 3.0);
        } else {
            sum += green;
        }
    }
    let color = sum / f32(taps);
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
    return vec4f(encode(color.rgb / max(color.a, 1e-5)) * color.a, color.a) * mask;
}
`;

// Tesserae after concept 7: bevelled, tilted, lit by one lamp, and flying in and out by their phase.
// Everything is in pixels from the origin of the batch. See web/ABI.md for the instances.
export const QUAD_BATCH_WGSL = /* wgsl */ `${QUAD_WGSL}${ENCODE_WGSL}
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
@group(0) @binding(0) var<uniform> draw: Draw;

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
fn within(p: vec2f) -> f32 {
    let half = draw.bounds.zw * 0.5;
    let q = abs(p + draw.place.xy - draw.bounds.xy - half) - half;
    return clamp(0.5 - max(q.x, q.y) * draw.view.y, 0.0, 1.0);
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
    return vec4f(encode(draw.grout.rgb), 1.0) * (draw.grout.a * within(in.at));
}

fn shadow_blur() -> f32 { return max(length(draw.surface.zw), 1.0); }
@vertex
fn vs_shadow(@builtin(vertex_index) vi: u32, q: Quad) -> VsOut { return lay(vi, q, shadow_blur(), true); }
@fragment
fn fs_shadow(in: VsOut) -> @location(0) vec4f {
    let soft = shadow_blur() * (1.0 + 2.0 * in.pose.w);
    let dark = 0.62 * in.color.a * smoothstep(-0.5 * soft, 0.5 * soft, facet(in, 0.0).z);
    return vec4f(0.0, 0.0, 0.0, dark * within(in.at));
}

@vertex
fn vs_quad(@builtin(vertex_index) vi: u32, q: Quad) -> VsOut { return lay(vi, q, 1.0 / draw.view.y, false); }
@fragment
fn fs_quad(in: VsOut) -> @location(0) vec4f {
    let bevel = min(max(draw.surface.x, 0.0), 0.5 * in.inner);
    let relief = min(max(draw.surface.x, 0.0), 1.0);
    let side = facet(in, bevel);
    let alpha = in.color.a * clamp(side.z * draw.view.y + 0.5, 0.0, 1.0) * within(in.at);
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
    return vec4f(glow, max(glow.r, max(glow.g, glow.b))) * within(in.at);
}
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
        width, height, Math.max(s.easePx || 0, 0), 0, ...s.lights.slice(0, 4).flat(),
    ]);
    return out;
}

/** Null without WebGPU, or when this browser refuses one of the pipelines. */
export async function initWebGpu(canvas, onLost = () => {}) {
    const gpu = globalThis.navigator?.gpu, adapter = await gpu?.requestAdapter();
    const context = adapter && canvas.getContext("webgpu");
    if (!context) return null;
    const device = await adapter.requestDevice();
    const format = gpu.getPreferredCanvasFormat();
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

    /** Clears `view`, then draws each of `steps`: a pipeline, its group, vertices, instances and their buffer. */
    function pass(encoder, view, steps, extent) {
        const p = encoder.beginRenderPass({
            colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        });
        if (extent) p.setScissorRect(0, 0, ...extent);
        for (const [target, group, vertices, instances = 1, data] of steps) {
            p.setPipeline(target);
            p.setBindGroup(0, group);
            if (data) p.setVertexBuffer(0, data);
            p.draw(vertices, instances);
        }
        p.end();
    }
    /** Draws `steps` on the canvas after what `encoder` already does. */
    function show(steps, encoder = device.createCommandEncoder()) {
        pass(encoder, context.getCurrentTexture().createView(), steps);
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
        kind: "webgpu",
        capabilities: { quadBatches: true, easedRim: true, croppedBackdrops: true },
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
            const batch = batches.get(s.id), steps = [];
            if (batch?.revision === s.revision) {
                device.queue.writeBuffer(quadDraw, 0, packQuadDraw(s, width, height, dpr));
                const quads = target => [target, quadGroup, 6, batch.count, batch.data];
                if (s.groutColor[3] > 0) steps.push([ground, quadGroup, 6]);
                if (batch.data) {
                    if (s.shadowOffset.some(Boolean)) steps.push(quads(shadow));
                    steps.push(quads(relief));
                    if (s.bloom > 0) steps.push(quads(halo));
                }
            }
            show(steps);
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
