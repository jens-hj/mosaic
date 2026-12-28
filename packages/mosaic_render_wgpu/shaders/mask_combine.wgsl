// Folds one mask layer into the accumulated mask.
//
// Bounded to the layer being masked, exactly as `layer.wgsl` bounds its own
// composite and from the same `LayerParams`: a mask only decides coverage
// where its layer draws, so shading the rest of the surface produces texels
// nothing reads. Unbounded, every mask layer cost a full surface of blended
// texture loads.

struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var source_tex: texture_2d<f32>;

struct Params {
    @location(0) opacity_min: vec4<f32>,
    @location(1) max: vec4<f32>,
};

// The bounds as two triangles, so only texels inside them are shaded.
var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
);

struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) @interpolate(flat) source_origin: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, params: Params) -> Out {
    let corner = CORNERS[vi];
    let dims = u.viewport * u.scale;
    let lo = select(vec2<f32>(0.0), max(params.opacity_min.yz * u.scale, vec2<f32>(0.0)), params.opacity_min.w > 0.5);
    let hi = select(dims, min(params.max.xy * u.scale, dims), params.opacity_min.w > 0.5);
    let pixel = lo + corner * (hi - lo);
    let ndc = (pixel - u.region.xy * u.scale) / (u.region.zw * u.scale) * 2.0 - vec2<f32>(1.0);
    var out: Out;
    out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
    out.source_origin = params.max.zw;
    return out;
}

@fragment
fn fs_main(input: Out) -> @location(0) vec4<f32> {
    return textureLoad(source_tex, vec2<i32>(input.pos.xy + u.region.xy * u.scale - input.source_origin), 0);
}
