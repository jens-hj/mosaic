// Mosaic's image pipeline: instanced, textured quads.
//
// Images share the glyph pipeline's instance layout (a quad with a UV
// sub-rect and clip fields — see `GlyphInstance`), but sample a full-color
// per-image texture instead of the coverage atlas, so they are a third
// pipeline the backend binds for image batches, interleaved in painter order.
// The texture view is sRGB, so the sampled value is already linear; the
// fragment premultiplies it to match the pipeline's blend state. The clip module comes from `shape.wgsl`.

struct Uniforms {
    // Logical-pixel viewport size (physical size / DPI scale factor).
    viewport: vec2<f32>,
    // Physical pixels per logical pixel (DPI scale factor).
    scale: f32,
    clip_start: u32,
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
    // (cos, sin, has_clip + inverted, head).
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
fn quad_corner(vi: u32) -> vec2<f32> {
    let right = vi == 1u || vi == 2u || vi == 4u;
    let bottom = vi == 2u || vi == 4u || vi == 5u;
    return select(vec2<f32>(-1.0), vec2<f32>(1.0), vec2<bool>(right, bottom));
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, inst: Inst) -> VsOut {
    let center = inst.bounds.xy;
    let half_size = inst.bounds.zw;
    let corner = quad_corner(vi);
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

    return VsOut(
        vec4<f32>(ndc, 0.0, 1.0),
        uv,
        world,
        inst.clip_bounds,
        inst.clip_radii,
        inst.clip_exps,
        inst.clip_rot,
    );
}

// CLIP_MODULE

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // The sRGB texture view decodes to linear on sample; premultiply here —
    // premultiplying the sRGB bytes on the CPU would blend in the wrong space.
    let texel = textureSample(image, image_sampler, in.uv);
    var color = vec4<f32>(texel.rgb * texel.a, texel.a);

    if (in.clip_rot.z > 0.5) {
        color *= clip_coverage(in.world, in.clip_bounds, in.clip_radii, in.clip_exps, in.clip_rot, i32(in.clip_rot.w));
    }

    return color;
}
