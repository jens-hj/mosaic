struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

struct In {
    @location(0) bounds: vec4<f32>,
    @location(1) params: vec4<f32>,
    @location(2) color: vec4<f32>,
};

struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) world: vec2<f32>,
    @location(1) @interpolate(flat) params: vec4<f32>,
    @location(2) @interpolate(flat) color: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, input: In) -> Out {
    let right = vi == 1u || vi == 4u || vi == 5u;
    let bottom = vi == 2u || vi == 3u || vi == 5u;
    let corner = select(vec2<f32>(0.0), vec2<f32>(1.0), vec2<bool>(right, bottom));
    let world = input.bounds.xy + corner * input.bounds.zw;
    let ndc = (world - u.region.xy) / u.region.zw * 2.0 - vec2(1.0);
    return Out(vec4(ndc.x, -ndc.y, 0.0, 1.0), world, input.params, input.color);
}

@fragment
fn fs_main(input: Out) -> @location(0) vec4<f32> {
    let index = u32(input.params.x);
    var color = input.color;
    if (index != 0u) {
        color = sample_paint(index, input.world, input.pos.xy + u.region.xy * u.scale);
    }
    let coverage = select(color.a, dot(color.rgb, vec3(0.2126, 0.7152, 0.0722)), input.params.y > 0.5);
    let value = clamp(coverage * input.params.z, 0.0, 1.0);
    return vec4(select(value, 1.0 - value, input.params.w > 0.5));
}
