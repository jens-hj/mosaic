// Composites one offscreen layer into its parent target.
//
// The layer texture is the same size as the target and lives in the same
// scene coordinates, so the composite is texel-exact: a quad over the layer's
// bounds (the whole target when unbounded), sampled by pixel position with
// textureLoad (no sampler, no filtering). Layer contents are premultiplied
// alpha, so multiplying all four channels by the group opacity dims the layer
// as one unit — overlap inside the layer never double-blends.

struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var layer_tex: texture_2d<f32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) opacity: f32,
    @location(1) @interpolate(flat) source_origin: vec2<f32>,
};

struct Params {
    @location(0) opacity_min: vec4<f32>,
    @location(1) max: vec4<f32>,
};

// The bounds as two triangles, so only texels inside them are shaded.
var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, params: Params) -> VsOut {
    let corner = CORNERS[vi];
    let dims = u.viewport * u.scale;
    let lo = select(vec2<f32>(0.0), max(params.opacity_min.yz * u.scale, vec2<f32>(0.0)), params.opacity_min.w > 0.5);
    let hi = select(dims, min(params.max.xy * u.scale, dims), params.opacity_min.w > 0.5);
    let pixel = lo + corner * (hi - lo);
    var out: VsOut;
    let ndc = (pixel - u.region.xy * u.scale) / (u.region.zw * u.scale) * 2.0 - vec2<f32>(1.0);
    out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
    out.opacity = params.opacity_min.x;
    out.source_origin = params.max.zw;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let color = textureLoad(layer_tex, vec2<i32>(in.pos.xy + u.region.xy * u.scale - in.source_origin), 0);
    return color * in.opacity;
}
