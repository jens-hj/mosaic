struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var image_tex: texture_2d<f32>;
@group(1) @binding(1) var image_sampler: sampler;

struct In {
    @location(0) bounds: vec4<f32>,
    @location(1) uv: vec4<f32>,
    @location(2) mask_bounds: vec4<f32>,
    @location(3) params: vec4<f32>,
};
struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) world: vec2<f32>,
    @location(2) @interpolate(flat) mask_bounds: vec4<f32>,
    @location(3) @interpolate(flat) params: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, input: In) -> Out {
    let right = vi == 1u || vi == 4u || vi == 5u;
    let bottom = vi == 2u || vi == 3u || vi == 5u;
    let corner = select(vec2<f32>(-1.0), vec2<f32>(1.0), vec2<bool>(right, bottom));
    let world = input.bounds.xy + corner * input.bounds.zw;
    let unit = corner * 0.5 + 0.5;
    let ndc = (world - u.region.xy) / u.region.zw * 2.0 - vec2(1.0);
    return Out(
        vec4(ndc.x, -ndc.y, 0.0, 1.0),
        mix(input.uv.xy, input.uv.zw, unit),
        world,
        input.mask_bounds,
        input.params,
    );
}

@fragment
fn fs_main(input: Out) -> @location(0) vec4<f32> {
    let lo = input.mask_bounds.xy;
    let hi = lo + input.mask_bounds.zw;
    if (any(input.world < lo) || any(input.world >= hi)) { discard; }
    let color = textureSample(image_tex, image_sampler, input.uv);
    let coverage = select(color.a, dot(color.rgb, vec3(0.2126, 0.7152, 0.0722)) * color.a, input.params.x > 0.5);
    let value = clamp(coverage * input.params.y, 0.0, 1.0);
    return vec4(select(value, 1.0 - value, input.params.z > 0.5));
}
