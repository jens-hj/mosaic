// Mosaic's glyph pipeline: instanced, atlas-textured quads.
//
// Text can't share the SDF shape pipeline (it samples a coverage atlas rather
// than evaluating a distance field), so it is a second pipeline the backend
// binds for glyph batches, interleaved with shape batches in painter order.
// Each instance is one glyph quad; the fragment shader reads coverage from the
// atlas, tints it with the (premultiplied) run color, and applies the same clip
// SDF test as shapes so text inside a clip is masked. The clip module comes from `shape.wgsl`.

struct Uniforms {
    // Logical-pixel viewport size (physical size / DPI scale factor).
    viewport: vec2<f32>,
    // Physical pixels per logical pixel (DPI scale factor).
    scale: f32,
    clip_start: u32,
    region: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var atlas_sampler: sampler;

struct Inst {
    // (center.xy, half_size.xy) in logical pixels.
    @location(0) bounds: vec4<f32>,
    // Atlas sub-rect (u0, v0, u1, v1), normalized.
    @location(1) uv: vec4<f32>,
    // Premultiplied linear RGBA. Unused when `paint.x` names a paint stack.
    @location(2) color: vec4<f32>,
    // (paint index, _, _, _) — 0 means `color` is the whole paint. Glyph
    // instances have no spare lane to hide this in the way shape instances do,
    // so it costs one attribute and one inter-stage variable.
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
    @location(2) @interpolate(flat) color: vec4<f32>,
    @location(3) @interpolate(flat) paint: vec4<f32>,
    @location(4) @interpolate(flat) clip_bounds: vec4<f32>,
    @location(5) @interpolate(flat) clip_radii: vec4<f32>,
    @location(6) @interpolate(flat) clip_exps: vec4<f32>,
    @location(7) @interpolate(flat) clip_rot: vec4<f32>,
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

    // t in [0,1] across the quad; y runs downward, matching atlas rows.
    let t = corner * 0.5 + vec2<f32>(0.5, 0.5);
    let uv = mix(inst.uv.xy, inst.uv.zw, t);

    // Logical pixels -> clip space, no half-pixel nudge. `mosaic-text` has
    // already snapped the run to the physical pixel grid, so the quad's edges
    // land on whole device pixels and a fragment at pixel center `row + 0.5`
    // samples the center of atlas texel `row` — one texel per device pixel.
    let ndc = vec2<f32>(
        (world.x - u.region.x) / u.region.z * 2.0 - 1.0,
        1.0 - (world.y - u.region.y) / u.region.w * 2.0,
    );

    return VsOut(
        vec4<f32>(ndc, 0.0, 1.0),
        uv,
        world,
        inst.color,
        inst.paint,
        inst.clip_bounds,
        inst.clip_radii,
        inst.clip_exps,
        inst.clip_rot,
    );
}

// CLIP_MODULE

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // Atlas holds 8-bit coverage in the red channel.
    var cov = textureSample(atlas, atlas_sampler, in.uv).r;

    if (in.clip_rot.z > 0.5) {
        cov *= clip_coverage(in.world, in.clip_bounds, in.clip_radii, in.clip_exps, in.clip_rot, i32(in.clip_rot.w));
    }

    // Resolve the paint. A gradient's geometry is in scene coordinates, so
    // sampling at `world` makes the ramp run across the whole text run rather
    // than restarting inside each glyph — the same code the shape pipeline runs.
    let paint_index = u32(in.paint.x);
    var color = in.color;
    if (paint_index != 0u) {
        color = sample_paint(paint_index, in.world, in.pos.xy + u.region.xy * u.scale);
    }

    // Perceptual sRGB coverage gamma compensation for linear-space sRGB render targets:
    // prevents the bright-edge halo on light-on-dark text and washed-out stems on dark-on-light text.
    let fg_luma = dot(color.rgb / max(color.a, 1e-4), vec3<f32>(0.2126, 0.7152, 0.0722));
    let gamma = mix(0.85, 1.45, clamp(sqrt(max(fg_luma, 0.0)), 0.0, 1.0));
    cov = pow(clamp(cov, 0.0, 1.0), gamma);

    // Color is premultiplied; scaling by coverage keeps it premultiplied.
    return color * cov;
}
