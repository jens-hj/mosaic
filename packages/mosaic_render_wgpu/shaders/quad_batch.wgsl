// Retained local geometry. Shadow, relief and halo draws share one record.
struct Uniforms {
    viewport: vec2f,
    scale: f32,
    clip_start: u32,
    region: vec4f,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

// CLIP_MODULE

struct Draw {
    bounds: vec4f,
    origin_time: vec4f, // scene origin, seconds, normalized reveal progress
    light: vec4f,       // local position, height, ambient
    color: vec4f,
    material: vec4f,    // bevel width, gloss, bloom, reserved
    shadow: vec4f,
    clip: ClipGpu,
};
@group(1) @binding(0) var<storage, read> draws: array<Draw>;

const SHADOW = 0u;
const RELIEF = 1u;
const HALO = 2u;
const HALO_RADIUS = 14.0;

struct Vertex {
    @builtin(position) pos: vec4f,
    @location(0) local: vec2f,
    @location(1) @interpolate(flat) top: vec4f,
    @location(2) @interpolate(flat) bottom: vec4f,
    @location(3) @interpolate(flat) pose: vec4f,
    @location(4) @interpolate(flat) pigment: vec4f,
    @location(5) @interpolate(flat) inner: f32,
    @location(6) @interpolate(flat) pass_index: u32,
};

fn reach(l: vec3f) -> f32 {
    return 1.0 / (1.0 + dot(l.xy, l.xy) / (4.0 * l.z * l.z));
}

fn shine(n: vec3f, l: vec3f, metal: f32, gloss: f32) -> f32 {
    let h = normalize(normalize(l) + vec3f(0, 0, 1));
    let exponent = mix(110.0, 70.0, metal) * exp2(4.0 * gloss - 2.0);
    return pow(max(dot(n, h), 0.0), exponent) * min(2.0 * gloss, 1.0);
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @location(0) p01: vec4f, @location(1) p23: vec4f,
           @location(2) surface: vec4f, @location(3) color: vec4f) -> Vertex {
    let draw = draws[vi / 18u];
    let kind = (vi / 6u) % 3u;
    let phase = clamp(surface.z, 0.0, 1.0);
    let t = clamp((draw.origin_time.w - 0.66 * phase) / 0.34, 0.0, 1.0);
    let z = 1.0 - smoothstep(0.0, 1.0, t);
    let lift = z * 46.0;
    let center = (p01.xy + p01.zw + p23.xy + p23.zw) * 0.25;
    var to = center - vec2f(0.0, 0.4 * lift);
    var pad = 1.0 / u.scale;
    let pose = vec4f(surface.xy, clamp(surface.w, 0.0, 1.0), z);
    var alpha = color.a * min(3.0 * t, 1.0);
    if (kind == SHADOW) {
        to = center + draw.shadow.xy + (center - draw.light.xy) * lift / draw.light.z;
        pad = max(length(draw.shadow.xy), 1.0) * (1.0 + 2.0 * z);
    } else if (kind == HALO) {
        let l = draw.light.xyz - vec3f(to, 0.0);
        alpha *= shine(normalize(vec3f(0.62 * pose.xy, 1.0)), l, pose.z, draw.material.y)
               * reach(l) * draw.material.z;
        if (alpha < 0.002) { alpha = 0.0; }
        pad = HALO_RADIUS;
    }
    let angle = (surface.x + 0.15 * sin(6.0 * draw.origin_time.z + phase * 6.2831853)) * z;
    let c = cos(angle);
    let s = sin(angle);
    let turn = mat2x2f(c, s, -s, c) * (1.0 + 0.7 * z);
    let a = to + turn * (p01.xy - center);
    let b = to + turn * (p01.zw - center);
    let e = to + turn * (p23.xy - center);
    let f = to + turn * (p23.zw - center);
    let inner = 0.25 * min(distance(a + f, b + e), distance(a + b, e + f));
    let lo = min(min(a, b), min(e, f));
    let hi = max(max(a, b), max(e, f));
    let i = vi % 6u;
    let corner = vec2<bool>(i == 1u || i == 2u || i == 4u, i == 2u || i >= 4u);
    let local = select(lo - pad, hi + pad, corner);
    let world = local + draw.origin_time.xy;
    let pos = (world - u.region.xy) / u.region.zw * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    return Vertex(vec4f(select(vec2f(0.0), pos, alpha > 0.0), 0.0, 1.0), local, vec4f(a, b),
                  vec4f(e, f), pose, vec4f(color.rgb, alpha), inner, vi / 6u);
}

fn hash(p: vec2f) -> f32 {
    var v = fract(p * vec2f(0.1031, 0.1030));
    v += vec2f(dot(v, v.yx + 33.33));
    return fract((v.x + v.y) * v.x);
}

fn noise(p: vec2f) -> f32 {
    let i = floor(p);
    let r = fract(p);
    let f = r * r * (3.0 - 2.0 * r);
    return mix(mix(hash(i), hash(i + vec2f(1, 0)), f.x),
               mix(hash(i + vec2f(0, 1)), hash(i + 1.0), f.x), f.y);
}

// Evaluate all four edge planes so a skewed tile has no diagonal seam.
// Keep these calls explicit to avoid local array strides in native SPIR-V.
fn edge_plane(a: vec2f, b: vec2f, p: vec2f, winding: f32, width: f32) -> vec3f {
    let side = b - a;
    let len = length(side);
    if (len < 0.0001) { return vec3f(0.0, 0.0, 1e4); }
    let n = vec2f(side.y, -side.x) * (winding / len);
    let d = dot(a - p, n);
    if (width <= 0.0) { return vec3f(0.0, 0.0, d); }
    return vec3f(n * clamp(1.0 - d / width, 0.0, 1.0), d);
}

fn facet(v: Vertex, width: f32) -> vec3f {
    let x = v.bottom.xy - v.top.xy;
    let y = v.bottom.zw - v.top.zw;
    let winding = select(-1.0, 1.0, x.x * y.y - x.y * y.x >= 0.0);
    let a = edge_plane(v.top.xy, v.top.zw, v.local, winding, width);
    let b = edge_plane(v.top.zw, v.bottom.xy, v.local, winding, width);
    let c = edge_plane(v.bottom.xy, v.bottom.zw, v.local, winding, width);
    let d = edge_plane(v.bottom.zw, v.top.xy, v.local, winding, width);
    return vec3f(a.xy + b.xy + c.xy + d.xy, min(min(a.z, b.z), min(c.z, d.z)));
}

fn shade(v: Vertex, encoded: bool) -> vec4f {
    let draw = draws[v.pass_index / 3u];
    let kind = v.pass_index % 3u;
    let world = v.local + draw.origin_time.xy;
    let inside = min(world - draw.bounds.xy, draw.bounds.zw - world);
    var coverage = clamp(0.5 + min(inside.x, inside.y) * u.scale, 0.0, 1.0);
    let clip = draw.clip;
    if (clip.rot.z > 0.5) {
        coverage *= clip_coverage(world, clip.bounds, clip.radii, clip.exps, clip.rot, i32(clip.rot.w));
    }
    let side = facet(v, select(0.0, min(draw.material.x, v.inner * 0.5), kind == RELIEF));
    let key = draw.color.rgb * draw.color.a;
    let c = v.pigment.rgb;
    if (kind == SHADOW) {
        let soft = max(length(draw.shadow.xy), 1.0) * (1.0 + 2.0 * v.pose.w);
        let alpha = 0.62 * v.pigment.a * smoothstep(-0.5 * soft, 0.5 * soft, side.z) * coverage;
        return vec4f(0.0, 0.0, 0.0, alpha);
    }
    if (kind == HALO) {
        let fade = clamp(1.0 + min(side.z, 0.0) / HALO_RADIUS, 0.0, 1.0);
        let glow = clamp(mix(key, c, 0.4) * (0.3 * v.pigment.a * fade * fade), vec3f(0.0), vec3f(1.0));
        return vec4f(glow, max(glow.r, max(glow.g, glow.b))) * coverage;
    }
    let alpha = v.pigment.a * clamp(side.z * u.scale + 0.5, 0.0, 1.0) * coverage;
    if (alpha <= 0.0) { discard; }
    let grain = vec2f(noise((v.local + vec2f(1, 0)) * 0.34),
                      noise((v.local + vec2f(0, 1)) * 0.34)) - noise(v.local * 0.34);
    let metal = v.pose.z;
    let relief = clamp(draw.material.x, 0.0, 1.0);
    let n = normalize(vec3f(v.pose.xy * 0.62 + side.xy * 0.85 - grain * relief * mix(0.24, 0.75, metal), 1.0));
    let l = draw.light.xyz - vec3f(v.local, 0.0);
    let fall = reach(l);
    let warm = mix(vec3f(1.0), key, 0.6);
    let dif = max(dot(n, normalize(l)), 0.0);
    let spec = shine(n, l, metal, draw.material.y);
    let soft = pow(dif, 14.0) * min(2.0 * draw.material.y, 1.0);
    let rim_dir = normalize(normalize(vec3f(0.78, -0.42, 0.3)) + vec3f(0, 0, 1));
    let rim = pow(max(dot(n, rim_dir), 0.0), 26.0);
    let sky = smoothstep(-0.35, 0.45, -n.y + n.x * 0.3);
    let ambient = draw.light.w / 0.35;
    let stone = c * ((0.17 + 0.15 * sky) * ambient + 1.25 * dif * fall * warm)
        + (key * 0.55 + c * 2.4) * (spec * 0.75 + soft * 0.07) * fall;
    let gold = c * ((0.24 + 0.4 * sky * sky) * ambient + 0.72 * dif * fall * warm)
        + (c * 0.75 * warm + 0.25 * key) * (spec * 1.9 + soft * 0.52) * fall + c * rim * 0.3;
    var lit = mix(stone, gold, metal) + vec3f(1.0, 0.42, 0.38) * rim * 0.05 + c * 0.75 * v.pose.w * fall;
    lit *= mix(1.0, 0.82 + 0.18 * smoothstep(0.0, 1.6, side.z), relief);
    lit = clamp(lit, vec3f(0.0), vec3f(1.0));
    if (encoded) {
        lit = select(1.055 * pow(lit, vec3f(1.0 / 2.4)) - 0.055, 12.92 * lit, lit < vec3f(0.0031308));
    }
    return vec4f(lit * alpha, alpha);
}

@fragment
fn fs_main(v: Vertex) -> @location(0) vec4f {
    return shade(v, false);
}

@fragment
fn fs_encoded(v: Vertex) -> @location(0) vec4f {
    return shade(v, true);
}
