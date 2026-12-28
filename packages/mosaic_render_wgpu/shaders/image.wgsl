// Mosaic's image pipeline: instanced, textured quads.
//
// Images share the glyph pipeline's instance layout (a quad with a UV
// sub-rect and clip fields — see `GlyphInstance`), but sample a full-color
// per-image texture instead of the coverage atlas, so they are a third
// pipeline the backend binds for image batches, interleaved in painter order.
// The texture view is sRGB, so the sampled value is already linear; the
// fragment premultiplies it to match the pipeline's blend state. The clip
// helpers are duplicated from `shape.wgsl` because WGSL has no include.

struct Uniforms {
    // Logical-pixel viewport size (physical size / DPI scale factor).
    viewport: vec2<f32>,
    // Physical pixels per logical pixel (DPI scale factor).
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

@group(1) @binding(0) var image: texture_2d<f32>;
@group(1) @binding(1) var image_sampler: sampler;

struct Inst {
    // (center.xy, half_size.xy) in logical pixels.
    @location(0) bounds: vec4<f32>,
    // Texture sub-rect (u0, v0, u1, v1), normalized.
    @location(1) uv: vec4<f32>,
    // Unused; present so the instance layout matches `GlyphInstance`.
    @location(2) color: vec4<f32>,
    // Unused; present so the instance layout matches `GlyphInstance`.
    @location(3) paint: vec4<f32>,
    // Clip shape, same layout as the shape pipeline.
    @location(4) clip_bounds: vec4<f32>,
    @location(5) clip_radii: vec4<f32>,
    @location(6) clip_exps: vec4<f32>,
    // (cos, sin, has_clip, _).
    @location(7) clip_rot: vec4<f32>,
    // (cos, sin, _, _) for rotation about the quad center.
    @location(8) quad_rot: vec4<f32>,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) world: vec2<f32>,
    @location(2) @interpolate(flat) clip_bounds: vec4<f32>,
    @location(3) @interpolate(flat) clip_radii: vec4<f32>,
    @location(4) @interpolate(flat) clip_exps: vec4<f32>,
    @location(5) @interpolate(flat) clip_rot: vec4<f32>,
};

// Unit quad corners in [-1, 1]; t01 maps them to [0, 1] for UV interpolation.
var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, inst: Inst) -> VsOut {
    let center = inst.bounds.xy;
    let half_size = inst.bounds.zw;
    let corner = CORNERS[vi];
    let local = corner * half_size;
    let world = center + vec2<f32>(
        inst.quad_rot.x * local.x - inst.quad_rot.y * local.y,
        inst.quad_rot.y * local.x + inst.quad_rot.x * local.y,
    );

    // t in [0,1] across the quad; y runs downward, matching image rows.
    let t = corner * 0.5 + vec2<f32>(0.5, 0.5);
    let uv = mix(inst.uv.xy, inst.uv.zw, t);

    let ndc = vec2<f32>(
        (world.x - u.region.x) / u.region.z * 2.0 - 1.0,
        1.0 - (world.y - u.region.y) / u.region.w * 2.0,
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.uv = uv;
    out.world = world;
    out.clip_bounds = inst.clip_bounds;
    out.clip_radii = inst.clip_radii;
    out.clip_exps = inst.clip_exps;
    out.clip_rot = inst.clip_rot;
    return out;
}

// --- Clip SDF (duplicated from shape.wgsl; WGSL has no include) -------------

fn is_circular(n: f32) -> bool {
    return n <= 2.0001 && n >= 1.9999;
}

fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (is_circular(n)) {
        return length(v);
    }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

fn sd_shape(p: vec2<f32>, half_size: vec2<f32>, radii: vec4<f32>, exps: vec4<f32>) -> vec2<f32> {
    var r: f32;
    var n: f32;
    if (p.x >= 0.0) {
        if (p.y >= 0.0) { r = radii.z; n = exps.z; }
        else { r = radii.y; n = exps.y; }
    } else {
        if (p.y >= 0.0) { r = radii.w; n = exps.w; }
        else { r = radii.x; n = exps.x; }
    }
    r = min(r, min(half_size.x, half_size.y));

    let q = abs(p) - half_size + vec2<f32>(r, r);
    let m = max(q, vec2<f32>(0.0, 0.0));

    var field: f32;
    var grad: vec2<f32>;
    if (m.x > 0.0 && m.y > 0.0) {
        // The circular corner's gradient is already a unit radial vector, so
        // the general form's three `pow` calls collapse to a normalize.
        if (is_circular(n)) {
            let p_norm = length(m);
            field = p_norm - r;
            grad = m / max(p_norm, 1e-6);
        } else {
            let e = select(0.0, 0.5, n < 1.0);
            let p_norm = pnorm(m, n);
            let inv = pow(max(p_norm, 1e-6), 1.0 - n);
            field = p_norm - r;
            grad = vec2<f32>(inv * pow(max(m.x, e), n - 1.0), inv * pow(max(m.y, e), n - 1.0));
        }
    } else {
        field = (m.x + m.y) - r + min(max(q.x, q.y), 0.0);
        if (m.x > 0.0) {
            grad = vec2<f32>(1.0, 0.0);
        } else if (m.y > 0.0) {
            grad = vec2<f32>(0.0, 1.0);
        } else if (q.x > q.y) {
            grad = vec2<f32>(1.0, 0.0);
        } else {
            grad = vec2<f32>(0.0, 1.0);
        }
    }
    return vec2<f32>(field, length(grad));
}

fn signed_distance(shape: vec2<f32>) -> f32 {
    return shape.x / max(shape.y, 1e-6);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // The sRGB texture view decodes to linear on sample; premultiply here —
    // premultiplying the sRGB bytes on the CPU would blend in the wrong space.
    let texel = textureSample(image, image_sampler, in.uv);
    var color = vec4<f32>(texel.rgb * texel.a, texel.a);

    // Clip coverage, where a clip is set. The filter width comes from the
    // scale factor rather than a derivative: `cd` is a distance in logical
    // pixels, so one physical pixel spans exactly `1 / scale` of it. That
    // removes the derivative builtin — which would have forced this whole
    // block to run on unclipped fragments too, since derivatives require
    // uniform control flow.
    if (in.clip_rot.z > 0.5) {
        let cc = in.clip_bounds.xy;
        let ch = in.clip_bounds.zw;
        let cco = in.clip_rot.x;
        let csi = in.clip_rot.y;
        let rel = in.world - cc;
        let cl = vec2<f32>(cco * rel.x + csi * rel.y, -csi * rel.x + cco * rel.y);
        let cd_raw = signed_distance(sd_shape(cl, ch, in.clip_radii, in.clip_exps));
        let cd = select(cd_raw, -cd_raw, in.clip_rot.z > 1.5);
        color = color * clamp(0.5 - cd * u.scale, 0.0, 1.0);
    }

    return color;
}
