// WebGPU renderers. The resident engine draws whole frames on the canvas of the page, see
// mosaic_gpu_contract.js. The blitting driver only has batched boxes, retained batches of lit quads,
// and the glass of backdrops, which a canvas cannot bend. It draws them to a transparent canvas that
// the renderer lays over its own. Pages store premultiplied sRGB. Light and surface shadows blend in linear space.

import {
    BOX_FLOATS, CLIP_WORDS, COVER, GLASS, ITEMS, ITEM_WORDS, LIGHT_WORDS, MAX_BOXES, PAGE_HEIGHT, PAGE_SLOTS,
    PAGE_WIDTH, PAINT, PAINTED, QUADS, QUAD_FLOATS, SCRATCH_HEIGHT, SCRATCH_WIDTH, SPILL_WORDS, SURFACE,
    SURFACE_SLOT, SURFACE_WORDS, SurfacePool, CROP_SLOTS, cropRects, includeLight, packSurface, pageSize,
} from "./mosaic_gpu_contract.js";
import { MAX_GROUPS, packPaint } from "./mosaic_paint.js";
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

const PI_WGSL = "const PI = 3.14159265;\n";
// Outlines, refraction and highlights, for the glass of backdrops and for surfaces.
const OPTICS_WGSL = /* wgsl */ `
const GLOSS_EXP_MIN = 3.0;
const GLOSS_EXP_MAX = 10.0;
const SPOT_PENUMBRA = 0.25;
const DISPERSION_SPREAD = 0.25;
const RIM_TAPS = 16.0;

// Distance to the outline of a box, and its outward normal.
fn box_field(p: vec2f, half: vec2f, radii: vec4f, exps: vec4f) -> vec3f {
    let right = p.x >= 0.0;
    let below = p.y >= 0.0;
    let corner = select(select(0, 1, right), select(3, 2, right), below);
    let r = min(radii[corner], min(half.x, half.y));
    let n = exps[corner];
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

struct Incident { dir: vec3f, attenuation: f32 };
// Where the light of the slots \`a\` and \`b\` comes from at \`world\`, and how much of it arrives.
fn incident(a: vec4f, b: vec4f, world: vec2f) -> Incident {
    var light = Incident(b.xyz, 1.0);
    if (a.w < 0.5 || a.w > 1.5) {
        light.dir = normalize(a.xyz - vec3f(world, 0.0));
        if (a.w > 1.5) {
            light.attenuation = spot_attenuation(dot(-light.dir, normalize(vec3f(b.xy, 0.0) - a.xyz)), b.z);
        }
        if (b.w > 0.0) { light.attenuation *= light_falloff(distance(a.xy, world), b.w); }
    }
    return light;
}

// The lobe of a highlight on a rim that rises with \`slope\`. \`shape\` is the spread and falloff of the light.
fn highlight(light_dir: vec3f, normal: vec2f, slope: f32, plateau: f32, wrap: f32, shape: vec2f, gloss: f32) -> f32 {
    let cos_tilt = inverseSqrt(slope * slope + 1.0);
    let sin_tilt = slope * cos_tilt;
    let cos_elev = length(light_dir.xy);
    let az = select(1.0, dot(normal, light_dir.xy / max(cos_elev, 1e-5)), cos_elev > 1e-5);
    var n_dot_l = sin_tilt * cos_elev * az + cos_tilt * light_dir.z;
    var window = 1.0;
    if (wrap >= 0.0) {
        let facing = select(1.0, -1.0, cos_elev > 1e-5 && sin_tilt < 0.0);
        n_dot_l = abs(sin_tilt) * cos_elev + cos_tilt * light_dir.z;
        window = mix(wrap_window(acos(clamp(az * facing, -1.0, 1.0)), wrap, shape.y), 1.0, plateau);
    }
    n_dot_l = mix(n_dot_l, light_dir.z, plateau);
    let exponent = exp2(mix(GLOSS_EXP_MIN, GLOSS_EXP_MAX, gloss));
    return pow(max(spread_lobe(n_dot_l, shape.x), 1e-4), exponent) * window;
}
`;
// Port of packages/mosaic_render_wgpu/shaders/backdrop.wgsl without its clip, which the canvas
// applies, and of the tangent aberration in sampling.wgsl. See the original for the reasoning.
const GLASS_PARAMS = /* wgsl */ `
struct Params {
    bounds: vec4f,       // center, half size
    radii: vec4f,        // top left, top right, bottom right, bottom left
    exps: vec4f,
    rotation: vec4f,     // cos, sin, reduction of the source, device pixel ratio
    transform: vec4f,    // scale, translation, kernel strength
    refraction: vec4f,   // bezel, thickness, index, profile
    displacement: vec4f, // amplitude, width, power, kind
    lighting: vec4f,     // lights, gloss, dispersion, kernel
    viewport: vec4f,     // size, softening of the rim, horizontal offset in a packed picture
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
fn field_grad(p: vec2f, half: vec2f) -> vec3f { return box_field(p, half, params.radii, params.exps); }

fn sample_backdrop(logical: vec2f) -> vec4f {
    let texel = clamp(logical * params.rotation.w / params.rotation.z - region.xy, vec2f(0.5), region.zw - vec2f(0.5));
    return textureSampleLevel(source, linear_clamp, (texel + vec2f(params.viewport.w, 0.0)) / vec2f(textureDimensions(source)), 0.0);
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
    if (delta <= 0.0) { return vec3f(thickness * sign(slope) * snell_deflection_tan(t, s, index)); }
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

fn lit_by(i: u32, world: vec2f, normal: vec2f, slope: f32, plateau: f32) -> vec3f {
    let light = incident(params.lights[i * 4u], params.lights[i * 4u + 1u], world);
    let energy = params.lights[i * 4u + 2u];
    let shape = params.lights[i * 4u + 3u];
    return energy.rgb * highlight(light.dir, normal, slope, plateau, energy.w, shape.xy, params.lighting.y) * light.attenuation;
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

export const GLASS_WGSL = /* wgsl */ `${QUAD_WGSL}${ENCODE_WGSL}${PI_WGSL}${OPTICS_WGSL}${GLASS_PARAMS}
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
    @location(6) @interpolate(flat) normals01: vec4f,
    @location(7) @interpolate(flat) normals23: vec4f,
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

// Shared by every pixel of a tile. A zero normal marks a collapsed side.
fn side_normal(side: vec2f, winding: f32) -> vec2f {
    let len = length(side);
    if (len < 1e-4) { return vec2f(0.0); }
    return vec2f(side.y, -side.x) * (winding / len);
}

fn hidden_tile() -> VsOut {
    var out: VsOut;
    out.pos.w = 1.0;
    return out;
}

// Lays quad \`q\` where it is at this progress, with room for \`pad\` pixels of softness around it.
fn lay(vi: u32, q: Quad, pad: f32, shadow: bool) -> VsOut {
    let phase = clamp(q.pose.z, 0.0, 1.0);
    let t = clamp((draw.timing.w - phase * (1.0 - FLIGHT)) / FLIGHT, 0.0, 1.0);
    if (t <= 0.0 || q.color.a <= 0.0) { return hidden_tile(); }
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
    if (any(hi + draw.place.xy <= vec2f(0.0)) || any(lo + draw.place.xy >= draw.view.zw)) { return hidden_tile(); }
    let at = mix(lo, hi, quad_corner(vi));
    let color = vec4f(q.color.rgb, q.color.a * min(3.0 * t, 1.0));
    let inner = 0.25 * min(distance(a + f, b + e), distance(a + b, e + f));
    let u = e - a;
    let v = f - b;
    let winding = select(-1.0, 1.0, u.x * v.y - u.y * v.x >= 0.0);
    return VsOut(clip_pos(at), at, vec4f(a, b), vec4f(e, f), vec4f(q.pose.xy, q.pose.w, z), color, inner,
        vec4f(side_normal(b - a, winding), side_normal(e - b, winding)),
        vec4f(side_normal(f - e, winding), side_normal(a - f, winding)));
}

// Outward lean of the bevels at \`at\`, and the distance to the nearest side, positive inside.
fn facet(in: VsOut, bevel: f32) -> vec3f {
    let p = array<vec2f, 4>(in.top.xy, in.top.zw, in.bottom.xy, in.bottom.zw);
    let normals = array<vec2f, 4>(in.normals01.xy, in.normals01.zw, in.normals23.xy, in.normals23.zw);
    var inside = 1e4;
    var lean = vec2f(0.0);
    for (var i = 0u; i < 4u; i++) {
        let n = normals[i];
        if (all(n == vec2f(0.0))) { continue; }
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
    return VsOut(clip_pos(at), at, vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0), 0.0, vec4f(0.0), vec4f(0.0));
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
    if (out.color.a <= 0.0) { return out; }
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

/** First and last texel of the distances of a contour. */
const extent = ({ x, y, width, height }) => [x, y, x + width - 1, y + height - 1];

/** Writes the words of a clip to the contour whose distances are at `tile`. The last one tells it from a box. */
export function packContourClip(out, at, { rect: [x, y, w, h], rotation = 0, inverted }, tile, dpr) {
    const [left, top, width, height] = tile.viewBox, [ox, oy] = tile.origin;
    out.set([
        (x + w / 2) * dpr, (y + h / 2) * dpr, w / 2 * dpr, h / 2 * dpr,
        tile.x + (left + width / 2 - ox) * tile.scale, tile.y + (top + height / 2 - oy) * tile.scale,
        Math.max(width / w, height / h) * tile.scale / dpr, 0,
        ...extent(tile), Math.cos(rotation), Math.sin(rotation), +!!inverted, 1,
    ], at);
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
@group(0) @binding(2) var contours: texture_2d<f32>;

fn contour_texel(at: vec2i) -> vec3f {
    let v = round(textureLoad(contours, at, 0) * 255.0);
    return vec3f((v.r + 256.0 * v.g - 32768.0) / 8.0, v.ba / 127.5 - 1.0);
}
// Distance to a contour in texels, and the way out of it. \`tile\` has the first and last texel of
// its distances. Their two bytes have to be put together before they are mixed.
fn contour_field(at: vec2f, tile: vec4f) -> vec3f {
    let place = at - 0.5;
    let held = clamp(place, tile.xy, tile.zw);
    let low = min(floor(held), tile.zw - 1.0);
    let f = held - low;
    let i = vec2i(low);
    let field = mix(mix(contour_texel(i), contour_texel(i + vec2i(1, 0)), f.x),
        mix(contour_texel(i + vec2i(0, 1)), contour_texel(i + vec2i(1, 1)), f.x), f.y);
    let steep = length(field.yz);
    let normal = select(vec2f(0.0, 1.0), field.yz / max(steep, 1e-5), steep > 0.01);
    if (all(held == place)) { return vec3f(field.x, normal); }
    // Past the tile the outline is where its closest texel says.
    let way = place - held + normal * field.x;
    return vec3f(length(way), way / max(length(way), 1e-5));
}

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
        let p = turned(at - box.xy, turn.xy);
        var inside: f32;
        if (turn.w > 0.5) {
            let map = words[i + 1];
            inside = clamp(0.5 - contour_field(map.xy + p * map.z, words[i + 2]).x / map.z, 0.0, 1.0);
        } else { inside = in_box(p, box.zw, words[i + 1], words[i + 2], 0.0); }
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

// Only the colour function comes from the app. Use the same coordinates, coverage
// and premultiplied page representation as the built-in analytic items.
const fragmentShader = (source, lanes) => /* wgsl */ `${ITEM}${ENCODE_WGSL}
${source}
@fragment
fn fs_main(in: Item) -> @location(0) vec4f {
    let size = 2.0 * in.a.zw;
    let uv = turned(in.pos.xy - in.a.xy, in.d.xy) / size + 0.5;
    var params: array<vec4f, ${lanes}>;
    for (var i = 0; i < ${lanes}; i++) { params[i] = words[i32(in.more.x) + i]; }
    let rgba = mosaic_fill(uv, size / globals.dpr, globals.dpr, params);
    let alpha = clamp(rgba.a, 0.0, 1.0) * covered(in);
    return vec4f(encode(rgba.rgb) * alpha, alpha);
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
    // Coverage attenuates layer light too. Use the local derivatives at curved edges.
    let aa = max(fwidthFine(d), 1e-4);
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

// Encoded colors go up to their alpha. What is over that is light by itself, encoded on its own, so
// that it survives where there is no alpha to divide by.
const GLOW_WGSL = /* wgsl */ `
fn linear(c: vec4f) -> vec4f {
    let dense = min(c.rgb, vec3f(c.a));
    return vec4f(decode(dense / max(c.a, 1e-5)) * c.a + decode(c.rgb - dense), c.a);
}
fn with_light(under: vec4f, light: vec3f) -> vec3f {
    let sum = linear(under).rgb + max(light, vec3f(0.0));
    let dense = min(sum, vec3f(under.a));
    return min(encode(dense / max(under.a, 1e-5)) * under.a + encode(sum - dense), vec3f(1.0));
}
`;

// Paints of mosaic_paint.js, see `packPaint` for the words.
const PAINTS_WGSL = /* wgsl */ `${constants("PAINT_", PAINT)}${PI_WGSL}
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
`;
const PAINTED_WGSL = /* wgsl */ `${ITEM}${ENCODE_WGSL}${DECODE_WGSL}${PAINTS_WGSL}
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

// The light of a layer, which \`picture\` has decoded. A mask only says what it leaves of the element
// itself, so light around that goes by the closest pixel at its edge.
@fragment
fn fs_emit(in: Item) -> @location(0) vec4f {
    let at = vec2i(in.pos.xy);
    var cover = clipped(in);
    if (in.how.x == COVER_MASK) {
        cover *= texel(in.how.y, vec2i(in.b.xy) + clamp(at - vec2i(in.a.xy), vec2i(0), vec2i(in.a.zw) - 1)).r;
    }
    return vec4f(textureLoad(picture, at, 0).rgb * (words[i32(in.more.x)].z * cover), 0.0);
}
`;

// Copies of a part of a surface, as if nothing were past its last texel.
const FILTER_SLOTS = Math.max(CROP_SLOTS, Math.ceil((BLUR_TAPS + 1) / 4));
const FILTER_WGSL = /* wgsl */ `${QUAD_WGSL}${FULLSCREEN_WGSL}${ENCODE_WGSL}${DECODE_WGSL}${GLOW_WGSL}
struct Filter {
    part: vec4f, // its first texel, and the last one from there
    axis: vec4f, // direction of a blur, then its taps to each side or the size of a block
    weights: array<vec4f, ${FILTER_SLOTS}>, // or source rectangles for a packed row
};
@group(0) @binding(0) var<uniform> params: Filter;
@group(0) @binding(1) var source: texture_2d<f32>;

struct Crop {
    @builtin(position) pos: vec4f,
    @location(0) @interpolate(flat) shift: vec2i,
};
@vertex
fn vs_crop(@builtin(vertex_index) vi: u32, @builtin(instance_index) index: u32) -> Crop {
    let source_rect = params.weights[index];
    var left = 0.0;
    for (var i = 0u; i < index; i++) { left += params.weights[i].z; }
    let origin = vec2f(left, 0.0);
    let at = (origin + quad_corner(vi) * source_rect.zw) / params.part.xy * 2.0 - 1.0;
    return Crop(vec4f(at.x, -at.y, 0.0, 1.0), vec2i(source_rect.xy - origin));
}
@fragment
fn fs_crop(in: Crop) -> @location(0) vec4f {
    return linear(textureLoad(source, vec2i(in.pos.xy) + in.shift, 0));
}

fn fetch(at: vec2i) -> vec4f {
    return textureLoad(source, vec2i(params.part.xy) + clamp(at, vec2i(0), vec2i(params.part.zw)), 0);
}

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

// The same for the light of a surface, which it has apart and which is already decoded.
@fragment
fn fs_look_light(@builtin(position) pos: vec4f) -> @location(0) vec4f { return fetch(vec2i(pos.xy)); }
@fragment
fn fs_shrink_light(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let size = i32(params.axis.z);
    let at = vec2i(pos.xy) * size;
    var sum = vec4f(0.0);
    for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) { sum += fetch(at + vec2i(x, y)); }
    }
    return sum / f32(size * size);
}

@fragment
fn fs_copy(@builtin(position) pos: vec4f) -> @location(0) vec4f { return textureLoad(source, vec2i(pos.xy), 0); }

@group(1) @binding(0) var light: texture_2d<f32>;
@fragment
fn fs_copy_light(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let color = textureLoad(source, vec2i(pos.xy), 0);
    return vec4f(with_light(color, textureLoad(light, vec2i(pos.xy), 0).rgb), color.a);
}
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
const LENS_WGSL = /* wgsl */ `${COVERED}${ENCODE_WGSL}${PI_WGSL}${OPTICS_WGSL}${GLASS_PARAMS}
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
/** Floats of `Place`, what a surface needs besides its words. */
const PLACE_FLOATS = 36;
// A surface of the contract's `SURFACE` words: light around it, its shadow, its face and its strokes.
// The math is that of packages/mosaic_render/surface.blood and contour.blood, in logical pixels.
const SURFACE_WGSL = /* wgsl */ `${COVERED}${ENCODE_WGSL}${DECODE_WGSL}${GLOW_WGSL}${PAINTS_WGSL}${OPTICS_WGSL}${constants("S_", SURFACE_SLOT)}
struct Place {
    region: vec4f, // of the picture that glass looks at, in its texels
    outer: vec4f,  // first and last texel of the outline's distances
    inner: vec4f,  // the same for the hollow of a medium
    middle: vec4f, // texel at the middle of the outline, and how far to move the whole mark
    hollow: vec4f, // texel at the origin of the view box in the inner distances, texels per unit, face flags
    view: vec4f,   // the middle in units of the view box, units and outer texels per logical pixel
    detail: vec4f, // of a face: packed picture offset. Of a shadow: offset, blur, spread. Of a stroke: width, offset, edges
    ink: vec4f,    // color of a shadow, or paint of a stroke
    draw: vec4f,   // first word, room around the outline, reduction of the picture, 1 if the target has holes
};
@group(1) @binding(0) var<uniform> place: Place;
@group(1) @binding(1) var source: texture_2d<f32>;
@group(1) @binding(2) var linear_clamp: sampler;

fn slot(at: i32) -> vec4f { return words[i32(place.draw.x) + at]; }

@vertex
fn vs_surface(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
    let rect = slot(S_rect);
    let angle = slot(S_outline).x;
    let p = (quad_corner(vi) * 2.0 - 1.0) * (rect.zw * 0.5 + place.draw.y);
    let world = rect.xy + rect.zw * 0.5 + place.middle.zw + turned(p, vec2f(cos(angle), -sin(angle)));
    let at = world * globals.dpr / globals.extent * 2.0 - 1.0;
    return vec4f(at.x, -at.y, 0.0, 1.0);
}

// The nearest point of an ellipse, by a few steps along the circle that fits its outline there.
fn ellipse_field(p: vec2f, half: vec2f) -> vec3f {
    let h = max(half, vec2f(1e-4));
    let a = abs(p);
    let squares = (h.x * h.x - h.y * h.y) * vec2f(1.0, -1.0) / h;
    var t = vec2f(0.70710678);
    for (var i = 0; i < 5; i++) {
        let e = squares * t * t * t;
        let q = a - e;
        t = clamp((q * (length(h * t - e) / max(length(q), 1e-6)) + e) / h, vec2f(0.0), vec2f(1.0));
        t = select(vec2f(1.0, 0.0), t / max(length(t), 1e-6), length(t) > 1e-6);
    }
    let normal = normalize(t / h);
    return vec3f(dot(a - h * t, normal), normal * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)));
}
fn surface_field(p: vec2f, half: vec2f) -> vec3f {
    let geometry = i32(slot(S_outline).y);
    if (geometry == 2) {
        let field = contour_field(place.middle.xy + p * place.view.w, place.outer);
        return vec3f(field.x / place.view.w, field.yz);
    }
    if (geometry == 1) { return ellipse_field(p, half); }
    return box_field(p, half, slot(S_radii), slot(S_exps));
}

struct Spot {
    world: vec2f,
    p: vec2f,       // from the middle, along the sides
    half: vec2f,
    turn: vec2f,
    d: f32,         // to the outline, negative inside
    normal: vec2f,  // out of it, on the page
    clip: f32,
};
fn has_liquid() -> bool { return (i32(place.hollow.w) & 4) != 0; }
fn spot(at: vec2f, face_mark: bool) -> Spot {
    var it: Spot;
    let rect = slot(S_rect);
    let angle = slot(S_outline).x;
    let clips = vec2i(slot(S_paint).zw);
    it.world = at / globals.dpr;
    it.half = rect.zw * 0.5;
    it.turn = vec2f(cos(angle), sin(angle));
    it.p = turned(it.world - rect.xy - it.half, it.turn);
    let field = surface_field(it.p, it.half);
    it.d = field.x;
    var n = field.yz;
    if (face_mark && (i32(place.hollow.w) & 6) == 6 && slot(S_outline).y == 2.0 && abs(it.d) < 6.0) {
        // The ray amplifies very small changes in the normal at polygon joins.
        // Estimate its tangent component over a short chord, preserving sharp corners.
        let t = vec2f(-n.y, n.x);
        let a = surface_field(it.p - 2.0 * t, it.half).x - it.d;
        let b = surface_field(it.p + 2.0 * t, it.half).x - it.d;
        let weight = (1.0 - smoothstep(0.25, 0.5, max(abs(a), abs(b)))) * (1.0 - smoothstep(3.0, 6.0, abs(it.d)));
        n = normalize(n + t * (0.25 * (b - a) * weight));
    }
    it.normal = turned(n, vec2f(it.turn.x, -it.turn.y));
    it.clip = clipped_by(at, clips.x, clips.y);
    return it;
}
fn face_cover(d: f32) -> f32 {
    if (slot(S_outline).y == 2.0) {
        let width = select(0.75, 1.0, (i32(place.hollow.w) & 2) != 0);
        return smoothstep(-width, width, -d * globals.dpr);
    }
    return clamp(0.5 - d * globals.dpr, 0.0, 1.0);
}
// A target with holes gets what is over the alpha apart, see fs_face_light.
fn stored(color: vec4f) -> vec4f {
    let rgb = select(color.rgb, min(color.rgb, color.aaa), place.draw.w > 0.5);
    return vec4f(with_light(vec4f(0.0, 0.0, 0.0, color.a), rgb), color.a);
}

// ---- light around the surface ----

// A point light can pass directly through the optical axis at zero height.
// Match the native and WebGL guards against normalizing a zero ray or spot axis.
fn center_ray(a: vec4f, b: vec4f, center: vec2f) -> Incident {
    if (a.w == 1.0) { return Incident(b.xyz, 1.0); }
    let delta = a.xyz - vec3f(center, 0.0);
    let ray = delta * inverseSqrt(max(dot(delta, delta), 1e-6));
    var gate = 1.0;
    if (b.w > 0.0) { gate = light_falloff(length(delta.xy), b.w); }
    if (a.w == 2.0) {
        let axis = vec3f(b.xy, 0.0) - a.xyz;
        gate *= spot_attenuation(-dot(ray, axis) * inverseSqrt(max(dot(axis, axis), 1e-6)), b.z);
    }
    return Incident(ray, gate);
}

// Light that the outline throws on what is \`d\` away from it, like LightSpillDraw.sample.
fn spilled(i: i32, edge: vec2f, normal: vec2f, d: f32) -> vec3f {
    let a = words[i];
    let b = words[i + 1];
    let energy = words[i + 2];
    let shape = words[i + 3];
    let reach = energy.w;
    if (reach <= 0.0 || d > reach) { return vec3f(0.0); }
    let fade = reach * shape.x;
    let tail = d - (reach - fade);
    var weight = 1.0;
    if (tail > 0.0 && fade > 1e-6) { weight = light_falloff(tail, fade); }
    var light = b.xyz;
    var response = clamp(light.z + dot(normal, light.xy), 0.0, 1.0);
    if (a.w != 1.0) {
        let delta = vec3f(a.xy - edge, a.z);
        let square = dot(delta, delta);
        light = delta * inverseSqrt(max(square, 1e-6));
        response = select(light.z * light.z, 1.0, square < 1e-6);
        weight *= select(0.0, light_falloff(length(delta.xy), b.w), b.w > 0.0);
        if (a.w == 2.0) {
            let axis = vec3f(b.xy - a.xy, -a.z);
            // The cone gates all of the response, or a carved rim would light outside of it.
            weight *= spot_attenuation(-dot(light, axis) * inverseSqrt(max(dot(axis, axis), 1e-6)), b.z);
        }
    }
    if (shape.w > 0.5) { response = max(response, dot(normalize(vec3f(normal * shape.z, 1.0)), light)); }
    let transmit = max(-shape.w, shape.w - 1.0);
    if (transmit > 0.0) {
        let rect = slot(S_rect);
        let ray = center_ray(a, b, rect.xy + 0.5 * rect.zw);
        let planar = length(ray.dir.xy);
        let facing = max(-dot(normal, ray.dir.xy) / max(planar, 1e-6), 0.0);
        let lobe = facing * facing * (1.0 - d / reach);
        let gate = select(0.0, ray.attenuation, a.w == 1.0 || b.w > 0.0);
        response = mix(weight * response, gate * planar * lobe * lobe * lobe, transmit);
        weight = 1.0;
    }
    if (weight * response <= 0.0) { return vec3f(0.0); }
    var tint = vec3f(1.0);
    if (shape.y > 0.0) {
        let paint = vec2i(words[i + 4].xy);
        let color = painted(paint.x, paint.y, edge);
        if (color.a > 0.0) { tint = mix(tint, color.rgb / color.a, shape.y); }
    }
    return energy.rgb * tint * (weight * response);
}
// The target decodes what it has, adds this as light and encodes the sum. It keeps its alpha.
@fragment
fn fs_spill(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let it = spot(pos.xy, false);
    // The pixels that the face only covers in part see the light of the outline itself.
    if (it.d * globals.dpr < -1.0 || it.clip <= 0.0) { return vec4f(0.0); }
    let spans = vec4i(slot(S_lights));
    let d = max(it.d, 0.0);
    var light = vec3f(0.0);
    for (var i = 0; i < spans.w; i++) {
        light += spilled(spans.z + i * ${SPILL_WORDS}, it.world - it.normal * it.d, it.normal, d);
    }
    return vec4f(light * it.clip, 0.0);
}

fn surface_shadow(pos: vec4f) -> vec4f {
    let it = spot(pos.xy, false);
    let d = surface_field(it.p - turned(place.detail.xy, it.turn), it.half).x;
    let dark = 1.0 - smoothstep(0.0, max(place.detail.z, 0.001), d - place.detail.w);
    return vec4f(place.ink.rgb, 1.0) * (place.ink.a * dark * (1.0 - face_cover(it.d)) * it.clip);
}
// On an opaque page the sRGB attachment decodes the destination before blending.
@fragment
fn fs_shadow(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    return surface_shadow(pos);
}
// A layer stores alpha * encode(rgb). Unpremultiply before decoding, as in WebGL2.
@fragment
fn fs_shadow_layer(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let top = surface_shadow(pos);
    if (top.a <= 0.0) { discard; }
    let dst = textureLoad(source, vec2i(pos.xy - slot(S_write).xy), 0);
    return stored(top + linear(dst) * (1.0 - top.a));
}

@fragment
fn fs_stroke(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let it = spot(pos.xy, false);
    let cover = clamp(0.5 - (abs(it.d - place.detail.y) - place.detail.x * 0.5) * globals.dpr, 0.0, 1.0);
    if (cover * it.clip <= 0.0) { return vec4f(0.0); }
    return stored(painted(i32(place.ink.x), i32(place.ink.y), it.world)) * (cover * it.clip);
}

// ---- the face ----

// Height of a profile and its slope, from the outline at 0 to the end of the bevel at 1.
fn height_slope(at: f32, profile: i32) -> vec2f {
    let x = clamp(at, 0.0, 1.0);
    let v = 1.0 - x;
    switch profile {
        case 0: { return vec2f(0.0); }
        case 2: { return vec2f(x * x, 2.0 * x); }
        case 3: { return vec2f(sin(PI * x), PI * cos(PI * x)); }
        case 4, 5: {
            let h = sqrt(sqrt(max(1.0 - v * v * v * v, 0.0)));
            let u = min(v, 0.999);
            let root = sqrt(1.0 - u * u * u * u);
            let slope = u * u * u / max(root * sqrt(root), 0.001);
            return select(vec2f(h, slope), vec2f(1.0 - h, -slope), profile == 5);
        }
        case 6: {
            let t = max(1.0 - x * (44.0 / 12.0), 0.0);
            return vec2f(1.0 - x * x * (3.0 - 2.0 * x) - (6.0 / 34.0) * t * t * t, -6.0 * x * v + (66.0 / 34.0) * t * t);
        }
        case 7: { return vec2f(1.0 - v * v * v * v, 4.0 * v * v * v); }
        case 9: { return vec2f(v * v - 1.0, -2.0 * v); }
        default: { return vec2f(1.0 - v * v, 2.0 * v); }
    }
}
fn schlick(f0: f32, cosine: f32) -> f32 {
    let v = 1.0 - clamp(cosine, 0.0, 1.0);
    return f0 + (1.0 - f0) * v * v * v * v * v;
}
// What is left of light after \`path\` through a material that leaves \`ref.rgb\` after \`ref.a\`.
fn transmitted(ref_: vec4f, path: f32) -> vec3f {
    return exp(log(clamp(ref_.rgb, vec3f(1e-6), vec3f(1.0))) * (path / max(ref_.a, 1e-6)));
}
// Outside the projected bounds a finite plane means completely full or
// empty. Neither the capillary rise nor the AA footprint can bring it back.
fn liquid_level(p: vec2f, extent: vec2f, n: vec2f, offset: f32, aa: f32) -> f32 {
    if (abs(offset) > dot(extent, abs(n))) {
        return sign(offset) * (max(extent.x, extent.y) + 2.0 * aa);
    }
    return (offset - dot(p, n)) / max(length(n), 1e-6);
}

// The backdrop is behind the entire relief. Project the cavity at the
// shell fraction of that distance, then sample height midway along the ray.
fn liquid_ray(bend: vec2f, thickness: f32, relief: vec4f) -> vec2f {
    return bend * clamp(thickness / max(relief.z, 1e-6), 0.0, 1.0);
}

// The wall and both projected edges of the free surface refract independently.
// Keep derivatives outside divergent coverage and light branches.
struct LiquidSection {
    edge: vec3f,
    chord: f32,
    contact: f32,
    radius: f32,
};
fn liquid_section(dist: vec2f, radius: f32) -> LiquidSection {
    let v = clamp(1.0 + dist.x / radius, 0.0, 1.0);
    let chord = sqrt(1.0 - v * v);
    let contact = v * v * v * v;
    let level = dist.y - 0.15 * radius * contact;
    let span = 0.075 * radius * chord;
    return LiquidSection(vec3f(dist.x, level - span, level + span), chord, contact, radius);
}

struct Liquid {
    transmission: vec3f,
    focus: vec3f,
    scatter: vec3f,
    top: vec3f,
    band: f32,
};
fn liquid_volume(section: LiquidSection, width: vec3f, up: vec2f, outward: vec2f,
                 logT: vec3f, path: f32, height: f32, aspect: f32, index: f32) -> Liquid {
    let edge = section.edge;
    let cover = smoothstep(-width, width, -edge);
    let wet = cover.x * cover.y;
    if (wet <= 0.0 || path <= 0.0) {
        return Liquid(vec3f(1.0), vec3f(1.0), vec3f(0.0), vec3f(0.0), 0.0);
    }
    let band = max(cover.y - cover.z, 0.0);
    let lip = cover.z * smoothstep(-0.055 * section.radius - width.z, width.z, edge.z);
    // The projected chord is also the cosine at a circular inner wall.
    // Rays beyond the critical angle travel farther before escaping.
    let chord = section.chord;
    let critical = sqrt(1.0 - 1.0 / max(index * index, 1.0));
    let trapped = 1.0 - smoothstep(0.0, max(critical, 1e-4), chord);
    // The projected area scales with chord squared. Taper optical thickness
    // by the same aspect at the shoulder as we gain in the belly. The
    // geometric mean of shell and relief shares the Snell secant in path.
    let belly = chord * chord;
    let depth = path * height * mix(1.0 / aspect, aspect, belly * belly);
    let travel = depth * (1.0 + 2.3 * trapped * trapped + 0.55 * lip - 0.42 * band);
    let t = exp(logT * travel);
    // Single scattering and internal focus escape from the midpoint of the
    // path. Only extinguished light can scatter, so clear media stay clear.
    let escape = sqrt(t);
    let scatter = wet * escape * (1.0 - t) * (1.0 - trapped);
    let across = outward - up * dot(outward, up);
    let tilt = edge.z / max(edge.z - edge.y, width.z);
    let top = normalize(vec3f(up - 0.95 * section.contact * across, 0.45 + 1.65 * clamp(tilt, 0.0, 1.0)));
    return Liquid(mix(vec3f(1.0), t, wet), mix(vec3f(1.0), escape, wet), scatter, top, band * cover.x);
}

fn liquid_light(fluid: Liquid, normal: vec3f, light: vec3f) -> vec3f {
    // At grazing incidence favor the forward lobe on the far shoulder.
    let forward = max(-dot(normal.xy, light.xy), 0.0);
    var radiance = fluid.scatter * (0.06 + 0.88 * forward * forward);
    if (fluid.band > 0.0) {
        let half_ray = light + vec3f(0.0, 0.0, 1.0);
        let half_dir = half_ray * inverseSqrt(max(dot(half_ray, half_ray), 1e-6));
        let gloss = pow(max(dot(fluid.top, half_dir), 0.0), 48.0);
        let diffuse = max(dot(fluid.top, light), 0.0);
        radiance += fluid.band * (0.24 * diffuse * fluid.focus + vec3f(0.55 * gloss));
    }
    return radiance;
}

fn liquid(it: Spot, bend: vec2f, relief: vec4f, x: f32, path: f32, thickness: f32, index: f32) -> Liquid {
    let offset = liquid_ray(bend, thickness, relief);
    let p = it.p + offset;
    let plane = slot(S_medium);
    let local = place.view.xy + p * place.view.z;
    var wall = 0.0;
    if (slot(S_inner).x >= 0.0) {
        wall = contour_field(place.hollow.xy + local * place.hollow.z, place.inner).x / (place.hollow.z * place.view.z);
    } else { wall = surface_field(p, it.half).x + plane.x; }
    let plane_offset = (plane.w - dot(place.view.xy, plane.yz)) / place.view.z;
    let aa = 1.0 / globals.dpr;
    let radius = min(it.half.x, it.half.y);
    let level = liquid_level(p, it.half, plane.yz, plane_offset, aa);
    let section = liquid_section(vec2f(wall, level), max(select(radius, min(radius, relief.y), relief.y > 0.0), aa));
    let width = max(vec3f(0.75 * aa), fwidthCoarse(section.edge));
    let up = -turned(normalize(plane.yz), vec2f(it.turn.x, -it.turn.y));
    var height = 1.0;
    var aspect = 1.0;
    if ((relief.x == 1.0 || relief.x == 4.0 || relief.x == 7.0) && relief.y > 0.0 && relief.z > 0.0) {
        height = height_slope(min(x + 0.5 * length(offset) / relief.y, 1.0), i32(relief.x)).x;
        aspect = sqrt(max(relief.z / max(thickness, 1e-6), 1.0));
    }
    let ref_ = slot(S_medium + 1);
    let logT = log(clamp(ref_.rgb, vec3f(1e-6), vec3f(1.0))) / max(ref_.a, 1e-6);
    return liquid_volume(section, width, up, it.normal, logT, path, height, aspect, index);
}

fn opaque_face(it: Spot, albedo: vec4f) -> vec4f {
    let relief = slot(S_material);
    let gain = slot(S_material + 1);
    let shadow = slot(S_material + 2).x;
    let profile = i32(relief.x);
    let bevel = relief.y;
    let inside = max(-it.d, 0.0);
    let h = height_slope(inside / max(bevel, 1e-6), profile);
    let z = select(0.0, relief.z * (h.x - height_slope(0.0, profile).x), bevel > 0.0);
    let slope = select(0.0, clamp(h.y * relief.z / max(bevel, 1e-6), -256.0, 256.0), inside < bevel);
    let normal = normalize(vec3f(it.normal * slope, 1.0));
    let cavity = max(-z, 0.0);
    let open = 1.0 - shadow * cavity / (inside + cavity + 1e-6);
    let fresnel = mix(1.0, schlick(0.04, normal.z), gain.w);
    let exponent = exp2(mix(GLOSS_EXP_MIN, GLOSS_EXP_MAX, relief.w));
    var base = albedo.rgb;
    var fluid: Liquid;
    if (has_liquid()) {
        let path = max(relief.z, 1.0);
        fluid = liquid(it, vec2f(0.0), relief, inside / max(bevel, 1e-6), path, path, 1.5);
        base *= fluid.transmission;
    }
    var color = base * (gain.x * open);
    let lights = vec2i(slot(S_lights).xy);
    for (var i = lights.x; i < lights.x + lights.y * ${LIGHT_WORDS}; i += ${LIGHT_WORDS}) {
        let light = incident(words[i], words[i + 1], it.world);
        let spread = words[i + 3].x;
        let toward = dot(it.normal, light.dir.xy);
        var visible = 1.0;
        if (cavity > 0.0 && toward > 0.0) {
            // The lip next to the light hides it from the floor below, softened by the size of the light.
            let soft = 1.0 / globals.dpr + inside * spread;
            visible = mix(1.0, smoothstep(-soft, soft, inside * light.dir.z - cavity * toward), shadow);
        }
        let cosine = dot(normal, light.dir);
        var shine = vec3f(pow(max(spread_lobe(cosine, spread), 1e-4), exponent) * gain.z * fresnel);
        if (has_liquid()) { shine += liquid_light(fluid, normal, light.dir); }
        color += words[i + 2].rgb * (light.attenuation * visible) * (base * (gain.y * max(cosine, 0.0)) + albedo.a * shine);
    }
    return vec4f(color, albedo.a);
}

fn picture_at(logical: vec2f) -> vec4f {
    let texel = clamp(logical * globals.dpr / place.draw.z - place.region.xy, vec2f(0.5), place.region.zw - vec2f(0.5));
    return textureSampleLevel(source, linear_clamp, (texel + vec2f(place.detail.x, 0.0)) / vec2f(textureDimensions(source)), 0.0);
}
struct Lens { profile: i32, bezel: f32, gain: f32, ease: f32, thickness: f32, index: f32, delta: f32, dx: f32 };
fn lens_depth(lens: Lens, d: f32) -> f32 {
    return clamp(select(-d, length(vec2f(d, lens.ease)), lens.ease > 0.0) / lens.bezel, lens.dx, 1.0);
}
// The slope of a pixel, averaged over its depth in the bezel.
fn lens_slope(lens: Lens, x: f32) -> f32 {
    let near = height_slope(clamp(x - 0.5 * lens.dx, lens.dx, 1.0), lens.profile).y;
    let far = height_slope(clamp(x + 0.5 * lens.dx, lens.dx, 1.0), lens.profile).y;
    return clamp(0.5 * (near + far) * lens.gain, -256.0, 256.0);
}
// How far glass of this slope bends red, green and blue toward the middle.
fn lens_bend(lens: Lens, slope: f32) -> vec3f {
    let t = abs(slope);
    let s = t * inverseSqrt(1.0 + t * t);
    let green = snell_deflection_tan(t, s, lens.index);
    if (lens.delta <= 0.0) { return vec3f(green * lens.thickness * sign(slope)); }
    return lens.thickness * sign(slope) * vec3f(snell_deflection_tan(t, s, max(lens.index - lens.delta, 1.0001)), green,
        snell_deflection_tan(t, s, lens.index + lens.delta));
}
fn split(at: vec2f, inward: vec2f, bend: vec3f, delta: f32) -> vec4f {
    let green = picture_at(at + inward * bend.y);
    if (delta <= 0.0) { return green; }
    let red = picture_at(at + inward * bend.x);
    let blue = picture_at(at + inward * bend.z);
    return vec4f(red.r, green.g, blue.b, (red.a + green.a + blue.a) / 3.0);
}

// Project the central refracted ray into the bowl. Snell scales its
// planar component by 1/index. A finite emitter broadens the focus.
fn focus_lobe(p: vec2f, half_size: vec2f, ray: vec2f, index: f32, spread: f32) -> f32 {
    let radius = min(half_size.x, half_size.y);
    let extent = length(ray) / max(length(ray / half_size), 1e-6);
    let offset = p + ray * (extent * min(1.08 / index, 0.82));
    let width = 0.21 + 0.24 * abs(spread);
    let q = offset / max(width * radius, 1e-5);
    return exp(-0.5 * dot(q, q)) * (0.21 / width) * (0.21 / width);
}

fn glass_face(it: Spot) -> vec4f {
    let relief = slot(S_material);
    let gain = slot(S_material + 1);
    let first = slot(S_glass);        // behind, sigma, scale, translation
    let second = slot(S_glass + 1);   // translation, thickness, index, dispersion
    let push = slot(S_glass + 2);     // displacement: amplitude, width, power, kind
    let third = slot(S_glass + 3);    // kernel and its strength, programs, transmission
    let clear = vec4f(third.w, slot(S_glass + 4).xyz);
    let aa = 1.0 / globals.dpr;
    var lens: Lens;
    lens.ease = slot(S_material + 2).y;
    lens.bezel = select(relief.y, min(relief.y, min(it.half.x, it.half.y)), lens.ease > 0.0);
    let round = lens.bezel > 0.0 && it.d >= -lens.bezel;
    let rim = max(lens.bezel, 1e-5);
    lens.bezel = rim;
    lens.profile = i32(relief.x);
    lens.gain = relief.z / rim;
    lens.thickness = second.y;
    lens.index = max(second.z, 1.0001);
    lens.delta = (lens.index - 1.0) * clamp(second.w, 0.0, 1.0) * DISPERSION_SPREAD;
    lens.dx = min(0.5 * aa / rim, 1.0);
    var x = 1.0;
    if (round || has_liquid()) { x = lens_depth(lens, it.d); }
    var slope = 0.0;
    if (round) { slope = lens_slope(lens, x); }

    let scale = max(first.z, 0.05);
    let rect = slot(S_rect);
    let center = rect.xy + it.half;
    var base = center + (it.world - center - vec2f(first.w, second.x)) / scale;
    if (push.x > 0.0 && push.w > 0.5) {
        let fade = pow(clamp(1.0 + it.d / max(push.y, 1e-4), 0.0, 1.0), max(push.z, 0.01));
        base += it.normal * (push.x * fade * select(1.0, -1.0, push.w < 1.5));
    }
    let inward = -it.normal;
    var bend = vec3f(0.0);
    var color: vec4f;
    let split_kernel = third.x == 1.0 && (round || lens.profile == 0);
    if (round) {
        // Let coverage fade liquid at the lip. Fading the ray too would sweep
        // the entire inset wall through the last pixel.
        let outer = select(smoothstep(0.0, aa, -it.d), 1.0, lens.ease > 0.0 || has_liquid());
        let fade = smoothstep(0.0, aa, it.d + rim) * outer;
        bend = lens_bend(lens, slope) * fade;
        var taps = 1;
        if (lens.ease > 0.0 && !split_kernel) {
            let near = lens_bend(lens, lens_slope(lens, lens_depth(lens, it.d + 0.5 * aa)));
            let far = lens_bend(lens, lens_slope(lens, lens_depth(lens, it.d - 0.5 * aa)));
            let travel = abs(near - far) * fade;
            let texels = (max(travel.x, max(travel.y, travel.z)) + aa / scale) * globals.dpr / place.draw.z;
            taps = i32(clamp(ceil(texels), 1.0, RIM_TAPS));
        }
        if (taps == 1) {
            if (!split_kernel) { color = split(base, inward, bend, lens.delta); }
        }
        else {
            for (var i = 0; i < taps; i++) {
                let along_ = aa * ((f32(i) + 0.5) / f32(taps) - 0.5);
                let there = lens_bend(lens, lens_slope(lens, lens_depth(lens, it.d + along_))) * fade;
                color += split(base + it.normal * (along_ / scale), inward, there, lens.delta);
            }
            color /= f32(taps);
        }
    } else if (!split_kernel) { color = picture_at(base); }
    if (split_kernel) {
        let shift = vec2f(-it.normal.y, it.normal.x) * third.y;
        let at = base + inward * bend.y;
        let red = picture_at(at + shift);
        let green = picture_at(at);
        let blue = picture_at(at - shift);
        color = vec4f(red.r, green.g, blue.b, max(red.a, max(green.a, blue.a)));
    }

    // The ray gets longer the more it bends, and loses light all the way.
    let path = length(vec2f(bend.y, lens.thickness));
    var shell = vec3f(1.0);
    if (any(clear.rgb < vec3f(1.0))) { shell = transmitted(clear, path); }
    var left = shell;
    var fluid: Liquid;
    if (has_liquid()) {
        fluid = liquid(it, turned(inward * bend.y, it.turn), relief, x, path, lens.thickness, lens.index);
        left *= fluid.transmission;
    }
    var rgb = color.rgb * left;
    var shine = gain.z;
    var through = shell;
    var focus = vec3f(0.0);
    var caustic = 0.0;
    if (slot(S_material + 2).z > 0.0 && (lens.profile == 1 || lens.profile == 4 || lens.profile == 7) && relief.y > 0.0 && relief.z > 0.0 && lens.thickness > 0.0) {
        caustic = slot(S_material + 2).z * clamp(2.0 * (lens.index - 1.0), 0.0, 1.0);
    }
    if (gain.w > 0.0) {
        // Only scene lights reflect. Keep the transmitted image on its refracted ray.
        let f = (lens.index - 1.0) / (lens.index + 1.0);
        let reflected = gain.w * schlick(f * f, inverseSqrt(1.0 + slope * slope));
        shine *= 1.0 - gain.w + reflected;
        through *= 1.0 - reflected;
    }
    let exit_light = through * color.a;
    if (has_liquid()) { through *= fluid.focus; }
    let lights = vec2i(slot(S_lights).xy);
    let plateau = smoothstep(0.8, 1.0, x);
    for (var i = lights.x; i < lights.x + lights.y * ${LIGHT_WORDS}; i += ${LIGHT_WORDS}) {
        let light = incident(words[i], words[i + 1], it.world);
        let shape = words[i + 3];
        if (caustic > 0.0) {
            let ray = center_ray(words[i], words[i + 1], center);
            let axis = turned(ray.dir.xy, it.turn);
            focus += words[i + 2].rgb * (ray.attenuation * focus_lobe(it.p, it.half, axis, lens.index, shape.x));
        }
        var lobe = vec3f(shine * highlight(light.dir, it.normal, slope, plateau, words[i + 2].w, shape.xy, relief.w));
        if (has_liquid()) {
            let normal = normalize(vec3f(it.normal * slope, 1.0));
            lobe += exit_light * liquid_light(fluid, normal, light.dir);
        }
        rgb += words[i + 2].rgb * (lobe * light.attenuation);
    }
    if (caustic > 0.0) {
        rgb += max(color.aaa - rgb, vec3f(0.0)) * through * (1.0 - exp(-caustic * focus));
    }
    return vec4f(rgb, color.a);
}

fn face(it: Spot) -> vec4f {
    let paint = vec2i(slot(S_paint).xy);
    let flags = i32(place.hollow.w);
    var color = vec4f(0.0);
    if (paint.y > 0) { color = painted(paint.x, paint.y, it.world); }
    if ((flags & 2) != 0) {
        let glass = glass_face(it);
        color = color + glass * (1.0 - color.a);
    } else if ((flags & 1) != 0) { color = opaque_face(it, color); }
    return color;
}
@fragment
fn fs_face(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let it = spot(pos.xy, true);
    let cover = face_cover(it.d) * it.clip;
    // A liquid uses quad derivatives right across the edge. For dry materials there is
    // no reason to shade an uncovered pixel. Discard keeps helper invocations alive.
    if (!has_liquid() && cover <= 0.0) { discard; }
    return stored(face(it)) * cover;
}
// The highlights that the alpha of the face has no room for.
@fragment
fn fs_face_light(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let it = spot(pos.xy, true);
    let cover = face_cover(it.d) * it.clip;
    let color = face(it);
    return vec4f(color.rgb - min(color.rgb, color.aaa), color.a) * cover;
}
`;

/** Shaders of the resident engine, by what they draw. */
export const RESIDENT_WGSL = {
    plain: PLAIN_WGSL, painted: PAINTED_WGSL, lens: LENS_WGSL, wall: WALL_WGSL, surface: SURFACE_WGSL,
    filter: FILTER_WGSL, stamp: STAMP_WGSL,
};
/**
 * A kind of `Draw` besides those of the contract, for engines with the `emission` capability: items
 * like those of PAINTED, that add the light which a layer has besides its colors to what is below.
 */
export const EMISSION = 5;

/** Bytes that dynamic offsets of a uniform have to be a multiple of on any device. */
const ALIGNED = 256;
const SIZES = { rgba8unorm: 4, "rgba8unorm-srgb": 4, rgba16float: 8, r8unorm: 1 };
function blending(srcFactor, dstFactor) {
    const sum = { srcFactor, dstFactor, operation: "add" };
    return { color: sum, alpha: sum };
}
const OVER = blending("one", "one-minus-src-alpha"), ADD = blending("one", "one"), HIDE = blending("zero", "one-minus-src-alpha");
/** Format of what blends as light, and the channels without alpha. */
const DECODED = "rgba8unorm-srgb", RGB = 7;
// Repeatedly encoding partially occluded light into eight bits can cross the
// coverage threshold when presenting a transparent page. Keep it linear.
const GLOW = "rgba16float";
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
        frame: layout({ visibility: both, buffer: { type: "uniform" } }, { visibility: both, buffer: { type: "read-only-storage" } }, texture),
        surface: layout(moving(both, PLACE_FLOATS * 4), texture, filtering),
        light: layout(texture),
        pages: layout(...SLOTS.map(() => texture), texture, filtering),
        lens: layout(moving(both, GLASS_FLOATS * 4), moving(seen, 16), moving(seen, 16), texture, filtering),
        wall: layout(moving(both, QUAD_DRAW_FLOATS * 4), moving(seen, 16)),
        filter: layout(moving(both, FILTER_FLOATS * 4), texture),
        stamp: layout({ visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }, texture),
    };
    const modules = Object.fromEntries(Object.entries(RESIDENT_WGSL).map(([name, code]) => [name, device.createShaderModule({ code })]));
    const makePipeline = (module, groups, vertexEntry, fragmentEntry, target, blend, buffers = []) => device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: groups.map(group => layouts[group]) }),
        vertex: { module, entryPoint: vertexEntry, buffers },
        fragment: { module, entryPoint: fragmentEntry, targets: [{ format: target, ...blend }] },
    });
    const pipeline = (name, ...args) => makePipeline(modules[name], ...args);
    const page = "rgba8unorm", copy = (entry, target, blend) => pipeline("filter", ["filter"], "vs_main", entry, target, blend);
    const tiles = name => ["wall", ["frame", "wall"], `vs_${name}`, `fs_${name}`, [vertices]];
    const surface = name => ["surface", ["frame", "surface"], "vs_surface", `fs_${name}`];
    /** What draws colors. */
    const marks = {
        plain: ["plain", ["frame", "pages"], "vs_item", "fs_main"], painted: ["painted", ["frame", "pages"], "vs_item", "fs_main"],
        lens: ["lens", ["frame", "lens"], "vs_main", "fs_main"], shadow: tiles("shadow"), relief: tiles("quad"), halo: tiles("halo"),
        surfaceShadow: surface("shadow"), surfaceFace: surface("face"), surfaceStroke: surface("stroke"),
    };
    const veils = new Map();
    const additive = (target, ...args) => pipeline(...args, target, { blend: ADD, writeMask: RGB });
    const emit = ["painted", ["frame", "pages"], "vs_item", "fs_emit"];
    return {
        layouts,
        async compileFragment(source, lanes) {
            device.pushErrorScope("validation");
            let module, plain, veil, checked;
            try {
                module = device.createShaderModule({ code: fragmentShader(source, lanes) });
                const make = (format, options) => makePipeline(module, ["frame", "pages"], "vs_item", "fs_main", format, options);
                plain = make(page, { blend: OVER });
                veil = make(GLOW, { blend: HIDE, writeMask: RGB });
            } finally {
                checked = device.popErrorScope();
            }
            const error = await checked;
            if (error) {
                const info = await module.getCompilationInfo?.();
                throw new Error(info?.messages.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n") || error.message);
            }
            return { plain, veil, lanes };
        },
        linear: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
        ...Object.fromEntries(Object.entries(marks).map(([name, [module, groups, vertex, fragment, buffers]]) =>
            [name, pipeline(module, groups, vertex, fragment, name === "surfaceShadow" ? DECODED : page, { blend: OVER }, buffers)])),
        /** What the mark `name` does to the light below it: it hides it, and a face can add some of its own. */
        veil(name) {
            if (!veils.has(name)) {
                const [module, groups, vertex, fragment, buffers] = marks[name], own = name === "surfaceFace";
                veils.set(name, pipeline(module, groups, vertex, own ? "fs_face_light" : fragment, GLOW,
                    { blend: own ? OVER : HIDE, writeMask: RGB }, buffers));
            }
            return veils.get(name);
        },
        layerShadow: pipeline(...surface("shadow_layer"), page, {}),
        // Light adds up decoded, and leaves alpha alone.
        spill: additive(DECODED, ...surface("spill")), layerSpill: additive(GLOW, ...surface("spill")),
        emit: additive(DECODED, ...emit), layerEmit: additive(GLOW, ...emit),
        faceLight: additive(DECODED, ...surface("face_light")),
        row: pipeline("filter", ["filter"], "vs_crop", "fs_crop", DECODED),
        look: copy("fs_look", DECODED), shrink: copy("fs_shrink", "rgba16float"), soften: copy("fs_soften", "rgba16float"),
        lookLight: copy("fs_look_light", DECODED, { blend: ADD }), shrinkLight: copy("fs_shrink_light", "rgba16float", { blend: ADD }),
        present: copy("fs_copy", format),
        presentLight: pipeline("filter", ["filter", "light"], "vs_main", "fs_copy_light", format),
        colors: pipeline("stamp", ["stamp"], "vs_stamp", "fs_color", "rgba8unorm"),
        covers: pipeline("stamp", ["stamp"], "vs_stamp", "fs_cover", "r8unorm"),
    };
}
const FILTER_FLOATS = 8 + 4 * FILTER_SLOTS;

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
    function texture(format, width, height, usage, viewFormats = []) {
        const t = device.createTexture({ size: [width, height], format, viewFormats, usage: usage | GPUTextureUsage.TEXTURE_BINDING });
        return { format, width, height, texture: t, view: t.createView(), id: ++made, groups: new Map() };
    }
    function surface(format, width, height, usage = 0, viewFormats = []) {
        stats.surfaceBytes += width * height * SIZES[format];
        return texture(format, width, height, GPUTextureUsage.RENDER_ATTACHMENT | usage, viewFormats);
    }
    function drop(old) {
        old.texture.destroy();
        // Expiring a blur target must not invalidate unrelated atlas groups.
        if (old.inPages) pages.clear();
    }
    function discard(old) {
        if (old.glow) discard(old.glow);
        stats.surfaceBytes -= old.width * old.height * SIZES[old.format];
        drop(old);
    }
    // Only the page and transparent layers can be the destination of a shadow.
    const pool = new SurfacePool((format, width, height) => surface(format, width, height,
        format === "rgba8unorm" ? GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST :
        format === DECODED ? GPUTextureUsage.COPY_DST : 0), discard);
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
    const surfaceGroup = source => held(source, "surface", () => group("surface", uniform(PLACE_FLOATS), source.view, linear));
    const lightGroup = source => held(source, "light", () => group("light", source.view));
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

    // Only queues without external image support need CPU staging.
    let pixels;
    function writeSprite(data, stride, { from: [left, top], page, x, y, width, height }) {
        const color = page.format === "rgba8unorm";
        const bytesPerRow = width * (color ? 4 : 1);
        if (!pixels || pixels.length < bytesPerRow * height) pixels = new Uint8Array(bytesPerRow * height);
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
            { bytesPerRow }, [width, height]);
    }

    function stamp(source, width, height, moves) {
        if (typeof queue.copyExternalImageToTexture !== "function") {
            const { data } = source.getContext("2d").getImageData(0, 0, width, height);
            for (const move of moves) writeSprite(data, width, move);
            return;
        }
        // A single color sprite needs no intermediate texture. Import a batch only once,
        // and let fs_cover move canvas alpha into the red channel of coverage pages.
        if (moves.length === 1 && moves[0].page.format === "rgba8unorm") {
            const { from, page, x, y, width, height } = moves[0];
            queue.copyExternalImageToTexture({ source, origin: from },
                { texture: page.texture, origin: [x, y], premultipliedAlpha: true }, [width, height]);
            return;
        }
        sheet ??= texture("rgba8unorm", SCRATCH_WIDTH, SCRATCH_HEIGHT, GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT);
        // What is premultiplied on the canvas stays exactly as it is.
        queue.copyExternalImageToTexture({ source, origin: [0, 0] }, { texture: sheet.texture, premultipliedAlpha: true }, [width, height]);
        if (places.length < 8 * moves.length) places = new Float32Array(16 * moves.length);
        const age = moving.age;
        const sorted = moves.every(m => m.page === moves[0].page) ? moves : [...moves].sort((a, b) => a.page.id - b.page.id);
        moving.reserve(places.length * 4);
        if (!sheetGroup || age !== moving.age) sheetGroup = group("stamp", { buffer: moving.buffer }, sheet.view);
        let at = 0;
        for (const move of sorted) {
            places[at++] = move.x;
            places[at++] = move.y;
            places[at++] = move.width;
            places[at++] = move.height;
            places[at++] = move.from[0];
            places[at++] = move.from[1];
            places[at++] = move.page.width;
            places[at++] = move.page.height;
        }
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

    // ---- contours ----

    /** Distances of the contours by id, all on one page. The bytes stay for when the page is made anew. */
    const contours = new Map(), shelf = { x: 0, y: 0, height: 0 };
    let contourPage = nothing;
    /** Finds a place for `tile` on the page of `width` by `height`, after those that have one. */
    function placed(tile, width, height) {
        if (shelf.x + tile.width > width) {
            shelf.x = 0;
            shelf.y += shelf.height;
            shelf.height = 0;
        }
        if (shelf.x + tile.width > width || shelf.y + tile.height > height) return false;
        tile.x = shelf.x;
        tile.y = shelf.y;
        shelf.x += tile.width;
        shelf.height = Math.max(shelf.height, tile.height);
        return true;
    }
    function write(tile) {
        const { x, y, width, height, scale, origin } = tile, page = contourPage;
        queue.writeTexture({ texture: page.texture, origin: [x, y] }, tile.rgba, { bytesPerRow: 4 * width }, [width, height]);
        tile.uv = [scale / page.width, scale / page.height, (x - origin[0] * scale) / page.width, (y - origin[1] * scale) / page.height];
    }
    /** Keeps the distances of a contour. What it returns says where, until the next one comes. */
    function uploadContour(id, revision, rgba, width, height, viewBox, { scale, origin }) {
        const old = contours.get(id);
        if (old?.revision === revision && old.rgba === rgba) return old;
        if (rgba.length !== 4 * width * height) throw new RangeError("Invalid Mosaic contour atlas");
        const tile = { id, revision, rgba, width, height, viewBox, scale, origin, x: 0, y: 0, uv: null, page: true };
        contours.set(id, tile);
        if (contourPage !== nothing && placed(tile, contourPage.width, contourPage.height)) {
            write(tile);
            return tile;
        }
        // The room of those that went comes back here.
        const all = [...contours.values()].sort((a, b) => b.height - a.height);
        for (let size = 256; ; size *= 2) {
            if (size > device.limits.maxTextureDimension2D) {
                contours.delete(id);
                throw new RangeError("Mosaic contours do not fit on one page");
            }
            shelf.x = shelf.y = shelf.height = 0;
            if (!all.every(it => placed(it, size, size))) continue;
            if (contourPage.width !== size) {
                if (contourPage !== nothing) discard(contourPage);
                contourPage = surface("rgba8unorm", size, size, GPUTextureUsage.COPY_DST);
            }
            break;
        }
        all.forEach(write);
        return tile;
    }
    function releaseContour(id) { contours.delete(id); }
    const contourOf = reference => {
        const tile = contours.get(reference?.id);
        return tile?.revision === reference?.revision ? tile : undefined;
    };

    // ---- frames ----

    let main = null, encoder = null;
    /** The render pass that is open, and whether it sees its target decoded. */
    let pass = null, decoded = false;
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
        function copy(target, pipeline, input, part, axis, taps, add) {
            const at = room(FILTER_FLOATS), step = begin(target.view, add ? null : CLEAR);
            values.set(part, at / 4);
            values.set(axis, at / 4 + 4);
            if (taps) values.set(taps, at / 4 + 8);
            step.setScissorRect(0, 0, width, height);
            step.setPipeline(pipeline);
            step.setBindGroup(0, filterGroup(input), [at]);
            step.draw(3);
            step.end();
        }
        pool.attach(snap, first);
        if (snap.parts) {
            const at = room(FILTER_FLOATS), step = begin(first.view, CLEAR);
            values.set([first.width, first.height], at / 4);
            values.set(cropRects(snap), at / 4 + 8);
            step.setPipeline(parts.row);
            step.setBindGroup(0, filterGroup(main), [at]);
            step.draw(6, snap.parts.length);
            step.end();
            return;
        }
        // An opaque page already stores exactly the encoded bytes of the sRGB view.
        // On transparent targets the shader must decode before premultiplying.
        if (!blurs && snap.stamp && encoder.copyTextureToTexture) {
            encoder.copyTextureToTexture({ texture: main.texture, origin: [x, y] }, { texture: first.texture }, [width, height]);
            return;
        }
        const part = [x, y, snap.width - 1, snap.height - 1];
        const from = on(snap.source), axis = [0, 0, reduction, 0];
        copy(first, blurs ? parts.shrink : parts.look, from, part, axis);
        if (from.lit) copy(first, blurs ? parts.shrinkLight : parts.lookLight, from.glow, part, axis, null, true);
        if (!blurs) return;
        const second = pool.borrow("rgba16float", width, height), radius = blurWeights(sigma, weights);
        const all = [0, 0, width - 1, height - 1];
        copy(second, parts.soften, first, all, [1, 0, radius, 0], weights);
        copy(first, parts.soften, second, all, [0, 1, radius, 0], weights);
        pool.give(second);
    }

    /** Goes on in a pass that sees the target like this, after `clear` if that is still to do. */
    function enter(target, bright, clear = null) {
        if (pass && decoded === bright) return;
        pass?.end();
        pass = begin(bright ? target.decoded : target.view, clear);
        pass.setBindGroup(0, frameGroup);
        decoded = bright;
    }

    /** Writes `Place` of a mark of `draw` that reaches `pad` past the outline. Returns where. */
    function placeOf({ first, record, snap }, { words: from }, holes, pad, detail = CLEAR, ink = CLEAR, shiftX = 0, shiftY = 0) {
        const at = room(PLACE_FLOATS), out = values, start = at / 4, rect = 4 * (first + SURFACE_SLOT.rect);
        const width = from[rect + 2], height = from[rect + 3], outer = contourOf(record.contour), inner = contourOf(record.medium?.inner);
        out.set(snap?.region ?? CLEAR, start);
        out.set(outer ? extent(outer) : CLEAR, start + 4);
        out.set(inner ? extent(inner) : CLEAR, start + 8);
        // An outline of its own has its view box fit in the middle. Any other counts from its corner.
        let units = 1, mx = width / 2, my = height / 2, density = 1, x = 0, y = 0;
        if (outer) {
            const [left, top, w, h] = outer.viewBox;
            units = Math.max(w / width, h / height);
            mx = left + w / 2;
            my = top + h / 2;
            density = units * outer.scale;
            x = outer.x + (mx - outer.origin[0]) * outer.scale;
            y = outer.y + (my - outer.origin[1]) * outer.scale;
        }
        out.set([x, y, shiftX, shiftY], start + 12);
        out.set(inner ? [inner.x - inner.origin[0] * inner.scale, inner.y - inner.origin[1] * inner.scale, inner.scale, 0] : CLEAR, start + 16);
        // Uniform across the draw so both sides of a pixel quad evaluate liquid derivatives.
        out[start + 19] = from[4 * (first + SURFACE_SLOT.outline) + 2];
        out.set([mx, my, units, density], start + 20);
        out.set(detail, start + 24);
        if (detail === CLEAR && snap?.offset) out[start + 24] = snap.offset;
        out.set(ink, start + 28);
        out.set([first, pad, snap?.reduction ?? 1, +holes], start + 32);
        return at;
    }
    // Glass can send a highlight through a hole even without an explicit spill.
    const emits = ({ kind, first, record, picture, snap }, { words: from }) => kind === EMISSION ? picture.surface.lit :
        kind === SURFACE && (from[4 * (first + SURFACE_SLOT.lights) + 3] > 0 || (snap && record.glass));
    /**
     * A surface: light around it, shadows, face, strokes. Its picture was taken before any of them.
     * The light goes into the colors of a target that is `solid`, and else to its `glow` when `veil` is on.
     */
    function drawMarks(target, draw, frame, veil) {
        const { first, record, snap, shadows = [], strokes = [], area: [left, top, right, bottom] } = draw, from = frame.words;
        const word = (slot, k) => from[4 * (first + SURFACE_SLOT[slot]) + k], flags = word("outline", 2), aa = 1 / frame.dpr;
        // Another shape would show if the distances of this one are gone.
        if ((word("outline", 1) === 2 && !contourOf(record.contour)) || (record.medium?.inner && !contourOf(record.medium.inner))) return;
        // Glass over the content of a layer shows its holes too, and the light in them.
        const holes = !target.solid, apart = Boolean(snap?.source);
        const mark = (pipeline, picture, ...place) => {
            const at = placeOf(draw, frame, holes || apart, ...place);
            pass.setPipeline(pipeline);
            pass.setScissorRect(left, top, right - left, bottom - top);
            pass.setBindGroup(1, surfaceGroup(picture), [at]);
            pass.draw(6);
        };
        const use = name => veil ? parts.veil(name) : parts[name];
        const start = word("lights", 2), count = word("lights", 3);
        if (count && (veil || !holes)) {
            let reach = 0;
            for (let i = 0; i < count; i++) reach = Math.max(reach, from[4 * (start + i * SPILL_WORDS) + 11]);
            if (!veil) enter(target, true);
            mark(veil ? parts.layerSpill : parts.spill, nothing, reach + aa);
        }
        const face = (flags || word("paint", 1)) && (snap || !(flags & 2));
        if (!shadows.length && !face && !strokes.length) return;
        for (const { props, color } of shadows) {
            const pad = Math.max(0, props[2] + props[3]) + aa;
            if (holes && !veil) {
                // Capture only the affected pixels, after any earlier shadows. The veil
                // pass attenuates the layer's separate light with the same coverage.
                pass?.end();
                pass = null;
                const size = [right - left, bottom - top];
                const saved = pool.borrow("rgba8unorm", ...size);
                encoder.copyTextureToTexture({ texture: target.texture, origin: [left, top] }, { texture: saved.texture }, size);
                enter(target, false);
                mark(parts.layerShadow, saved, pad, props, color, props[0], props[1]);
                pool.give(saved);
            } else {
                if (!veil) enter(target, true);
                mark(use("surfaceShadow"), nothing, pad, props, color, props[0], props[1]);
            }
        }
        if (!veil && (face || strokes.length)) enter(target, false);
        if (face) mark(use("surfaceFace"), snap?.surface ?? nothing, aa);
        if (face && apart && !holes) {
            enter(target, true);
            mark(parts.faceLight, snap.surface, aa);
            if (strokes.length) enter(target, false);
        }
        for (const { detail, ink } of strokes)
            mark(use("surfaceStroke"), nothing, Math.max(0, detail[1] + detail[0] / 2) + aa, detail, ink);
    }

    /** Draws on the colors of `target`, or with `veil` what the same draw does to its light. */
    function drawOne(target, draw, frame, veil = false) {
        const { width, height, dpr } = frame, { kind, record, area: [left, top, right, bottom] } = draw;
        const use = name => pass.setPipeline(veil ? parts.veil(name) : parts[name]);
        if (kind === SURFACE) {
            drawMarks(target, draw, frame, veil);
            pass.setScissorRect(0, 0, width, height);
            return;
        }
        if (kind === EMISSION) {
            const { glow, lit } = draw.picture.surface;
            if (!lit || (!veil && !target.solid)) return;
            if (!veil) enter(target, true);
            pass.setPipeline(veil ? parts.layerEmit : parts.emit);
            pass.setBindGroup(1, pageGroup(draw.pages, glow));
            pass.draw(6, draw.count, 0, draw.first);
            return;
        }
        if (!veil) enter(target, false);
        if (kind === ITEMS || kind === PAINTED) {
            if (draw.fragment) pass.setPipeline(veil ? draw.fragment.veil : draw.fragment.plain);
            else use(kind === ITEMS ? "plain" : "painted");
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
            values[at / 4 + 35] = snap.offset ?? 0;
            values.set(snap.region, region / 4);
            use("lens");
            pass.setBindGroup(1, lensGroup(snap.surface), [at, region, clips]);
            pass.draw(6);
        } else {
            const batch = batches.get(record.id);
            if (batch?.data) {
                const at = room(QUAD_DRAW_FLOATS);
                values.set(packQuadDraw(record, width / dpr, height / dpr, dpr), at / 4);
                pass.setBindGroup(1, wallGroup, [at, clips]);
                pass.setVertexBuffer(0, batch.data);
                for (const step of [record.shadowOffset.some(Boolean) && "shadow", "relief", record.bloom > 0 && "halo"]) if (step) {
                    use(step);
                    pass.draw(6, batch.count);
                }
            }
        }
        pass.setScissorRect(0, 0, width, height);
    }
    /** Brings the light of a target with holes up to date after `draws`. Its colors cannot tell it from themselves. */
    function shade(target, draws, frame) {
        const start = target.lit ? 0 : draws.findIndex(draw => emits(draw, frame));
        if (start < 0) return;
        target.glow ??= surface(GLOW, target.width, target.height);
        pass = begin(target.glow.view, target.lit ? null : CLEAR);
        pass.setBindGroup(0, frameGroup);
        for (let i = start; i < draws.length; i++) {
            if (target === main && emits(draws[i], frame)) includeLight(target, draws[i].area);
            drawOne(target, draws[i], frame, true);
        }
        pass.end();
        pass = null;
        target.lit = true;
    }

    /** Makes room for all that a frame may write, as its groups name the buffers. */
    function prepare({ width, height, dpr, wordCount, itemCount, passes }) {
        let count = 1;
        for (const { snaps, draws } of passes) {
            count += 4 * snaps.length;
            for (const { kind, shadows, strokes } of draws) {
                // Twice, in case that there is light below.
                if (kind === GLASS || kind === QUADS) count += 8;
                else if (kind === SURFACE) count += 5 + 2 * ((shadows?.length ?? 0) + (strokes?.length ?? 0));
            }
        }
        uniforms.reserve(count * 2 * ALIGNED);
        words.reserve(16 * (wordCount + itemCount * ITEM_WORDS));
        if (values.length < uniforms.size / 4) values = new Float32Array(uniforms.size / 4);
        const now = `${words.age},${uniforms.age},${contourPage.id}`;
        if (ages !== now) {
            ages = now;
            frameGroup = group("frame", { buffer: globals }, { buffer: words.buffer }, contourPage.view);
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
        pool.captures(passes);
        if (main?.width !== width || main.height !== height) {
            if (main) discard(main);
            main = surface("rgba8unorm", width, height, GPUTextureUsage.COPY_SRC, [DECODED]);
            main.decoded = main.texture.createView({ format: DECODED });
        }
        prepare(frame);
        encoder = device.createCommandEncoder();
        for (const { target, clear, snaps, draws } of passes) {
            if (target) target.surface ??= pool.borrow("rgba8unorm", width, height, true);
            for (const snap of snaps) if (!snap.surface) take(snap);
            if (clear || draws.length) {
                const shown = on(target);
                if (clear) {
                    // Only what covers every pixel to begin with has no holes later.
                    shown.solid = clear[3] >= 1;
                    shown.lit = false;
                    shown.lightBounds = null;
                    enter(shown, false, clear);
                }
                for (const draw of draws) drawOne(shown, draw, frame);
                pass?.end();
                pass = null;
                if (!shown.solid) shade(shown, draws, frame);
            }
            // A layer is only looked at once, by what puts it on the one below.
            for (const { source } of snaps) if (source && source !== target) release(source);
            for (const { picture } of draws) if (picture?.layer) release(picture);
        }
        for (const { snaps } of passes) for (const snap of snaps) pool.releaseCapture(snap);
        const last = begin(context.getCurrentTexture().createView(), CLEAR);
        const [l, t, r, b] = main.lightBounds ?? CLEAR;
        last.setBindGroup(0, filterGroup(main), [room(FILTER_FLOATS)]);
        if (!main.lit || l || t || r < width || b < height) {
            last.setPipeline(parts.present);
            last.draw(3);
        }
        if (main.lit) {
            last.setPipeline(parts.presentLight);
            last.setBindGroup(1, lightGroup(main.glow));
            last.setScissorRect(l, t, r - l, b - t);
            last.draw(3);
        }
        last.end();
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

    // ---- one surface at a time, see `MaterialBackend` ----

    const clipStack = [];
    /** Draws nothing but this surface, over what the source canvas shows, which has the size of the frame. */
    function drawSurface(record, source, crop, w, h, dpr) {
        const width = Math.round(w * dpr), height = Math.round(h * dpr), { lights, spills, glass } = record;
        const clips = clipStack.map(clip => [clip, contourOf(clip.contour)]);
        if (clips.some(([, tile]) => !tile)) return;
        const direct = SURFACE_WORDS + clips.length * CLIP_WORDS, spilt = direct + lights.length * LIGHT_WORDS;
        let out = new Float32Array(4 * (spilt + spills.length * SPILL_WORDS)), used = out.length;
        const more = floats => {
            const at = used, larger = new Float32Array(used += floats);
            larger.set(out);
            return { out: out = larger, at };
        };
        const span = paint => paint ? [used / 4, packPaint(paint, record.rect, more).ops.length] : [0, 0];
        const fill = span(record.fill), strokes = record.strokes.map(({ width, offset, edges, paint }) =>
            ({ detail: [width, offset, edges, 0], ink: [...span(paint), 0, 0] }));
        spills.forEach(({ slots, paint }, i) => {
            const tint = span(paint);
            out.set([...slots, ...tint, 0, 0], 4 * (spilt + i * SPILL_WORDS));
        });
        lights.forEach((slots, i) => out.set(slots, 4 * (direct + i * LIGHT_WORDS)));
        clips.forEach(([clip, tile], i) => packContourClip(out, 4 * (SURFACE_WORDS + i * CLIP_WORDS), clip, tile, dpr));
        let snap = null;
        if (glass && source) {
            const picture = surface("rgba8unorm", width, height, GPUTextureUsage.COPY_DST);
            queue.copyExternalImageToTexture({ source }, { texture: picture.texture, premultipliedAlpha: true }, [width, height]);
            const { x, y, width: across, height: down } = crop ?? { x: 0, y: 0, width, height };
            snap = { source: { surface: picture }, x, y, width: across, height: down, ...blurLevel(glass.sigma * dpr) };
        }
        const area = [0, 0, width, height], outer = contourOf(record.contour), inner = contourOf(record.medium?.inner);
        packSurface(out, 0, record, {
            write: area, read: snap && [snap.x, snap.y, snap.x + snap.width, snap.y + snap.height], uv: outer?.uv,
            lights: [direct, lights.length, spilt, spills.length], paint: [...fill, SURFACE_WORDS, clips.length],
            page: outer ? 0 : -1, innerPage: inner ? 0 : -1, scale: outer?.scale, innerScale: inner?.scale, dpr,
        });
        const draw = { kind: SURFACE, first: 0, area, record, snap, shadows: record.shadows, strokes };
        render({ width, height, dpr, words: out, wordCount: used / 4, items: out, itemCount: 0,
            passes: [{ target: null, clear: CLEAR, snaps: snap ? [snap] : [], draws: [draw] }] });
    }

    return {
        capabilities: { quadBatches: true, easedRim: true, surfaces: true, contours: true, lightSpill: true, resident: true, emission: true, packedCrops: true },
        compileFragment: parts.compileFragment,
        stats, render, stamp, createPicture, createPage, dropPage: discard, dropPicture: drop, uploadQuadBatch, releaseQuadBatch,
        uploadContour, releaseContour, drawSurface,
        pushContourClip(record) { clipStack.push(record); },
        popClip() { clipStack.pop(); },
    };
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
