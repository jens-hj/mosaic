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
    @location(1) @interpolate(flat) outline_bounds: vec4<f32>,
    @location(2) @interpolate(flat) outline_radii: vec4<f32>,
    @location(3) @interpolate(flat) outline_exps: vec4<f32>,
    @location(4) @interpolate(flat) outline_rotation: vec4<f32>,
    @location(5) @interpolate(flat) source_origin: vec2<f32>,
    @location(6) @interpolate(flat) mask_bounds: vec4<f32>,
    @location(7) @interpolate(flat) mask_params: vec4<f32>,
    @location(8) @interpolate(flat) mask_color: vec4<f32>,
};
struct Params {
    @location(0) opacity_min: vec4<f32>,
    @location(1) max: vec4<f32>,
    @location(2) outline_bounds: vec4<f32>,
    @location(3) outline_radii: vec4<f32>,
    @location(4) outline_exps: vec4<f32>,
    @location(5) outline_rotation: vec4<f32>,
    @location(6) mask_bounds: vec4<f32>,
    @location(7) mask_params: vec4<f32>,
    @location(8) mask_color: vec4<f32>,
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
    let ndc = (pixel - u.region.xy * u.scale) / (u.region.zw * u.scale) * 2.0 - vec2(1.0);
    var out: VsOut;
    out.pos = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    out.opacity = params.opacity_min.x;
    out.source_origin = params.max.zw;
    out.mask_bounds = params.mask_bounds;
    out.mask_params = params.mask_params;
    out.mask_color = params.mask_color;
    out.outline_bounds = params.outline_bounds;
    out.outline_radii = params.outline_radii;
    out.outline_exps = params.outline_exps;
    out.outline_rotation = params.outline_rotation;
    return out;
}

fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (abs(n - 2.0) < 0.0001) { return length(v); }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

fn outline_field(p: vec2<f32>, half_size: vec2<f32>, radii: vec4<f32>, exps: vec4<f32>) -> f32 {
    var r: f32;
    var n: f32;
    if (p.x >= 0.0) {
        if (p.y >= 0.0) { r = radii.z; n = exps.z; } else { r = radii.y; n = exps.y; }
    } else {
        if (p.y >= 0.0) { r = radii.w; n = exps.w; } else { r = radii.x; n = exps.x; }
    }
    r = min(r, min(half_size.x, half_size.y));
    let q = abs(p) - half_size + vec2<f32>(r);
    return pnorm(max(q, vec2<f32>(0.0)), n) - r + min(max(q.x, q.y), 0.0);
}

@fragment
fn fs_main(input: VsOut) -> @location(0) vec4<f32> {
    let scene_pixel = input.pos.xy + u.region.xy * u.scale;
    let pixel = vec2<i32>(scene_pixel - input.source_origin);
    let layer = textureLoad(layer_tex, pixel, 0);
    let world = scene_pixel / u.scale;
    let rel = world - input.outline_bounds.xy;
    let c = input.outline_rotation.x;
    let s = input.outline_rotation.y;
    let local = vec2<f32>(c * rel.x + s * rel.y, -s * rel.x + c * rel.y);
    let d = outline_field(local, input.outline_bounds.zw, input.outline_radii, input.outline_exps);
    let gradient = vec2<f32>(dpdx(d), dpdy(d));
    let gradient_len = length(gradient);
    let has_outline = input.outline_rotation.z > 0.5;
    let outline_coverage = clamp(0.5 - d / max(fwidth(d), 1e-6), 0.0, 1.0);
    // Evaluate derivatives before the return. Zero-alpha emissive spill
    // must keep its RGB, so test all four components for an empty texel.
    if (all(layer == vec4<f32>(0.0))) { return layer; }
    let mask = analytic_coverage(input, world);
    let content_mask = mask * select(1.0, outline_coverage, has_outline);
    let additive_only = layer.a <= 1e-6 && any(layer.rgb > vec3<f32>(1e-7));
    if (!additive_only) {
        return layer * (content_mask * input.opacity);
    }
    let outward = select(vec2<f32>(0.0), gradient / max(gradient_len, 1e-6), gradient_len > 1e-6);
    let edge = world - outward * max(d, 0.0);
    let edge_pixel = clamp(floor(edge * u.scale), input.source_origin, input.source_origin + vec2<f32>(textureDimensions(layer_tex)) - vec2(1.0));
    let edge_mask = analytic_coverage(input, (edge_pixel + vec2(0.5)) / u.scale);
    // Spill is deliberately stored as additive RGB with zero alpha. Gate it
    // by the combined mask at the nearest point on the original outer edge,
    // then let it escape that edge; internal mask boundaries do not emit.
    let gated_spill = select(1.0, edge_mask, has_outline);
    let rgb_mask = select(content_mask, gated_spill, additive_only);
    return vec4<f32>(layer.rgb * rgb_mask, layer.a * content_mask) * input.opacity;
}

fn analytic_coverage(input: VsOut, world: vec2<f32>) -> f32 {
    let index = u32(input.mask_params.x);
    let color = select(input.mask_color, sample_paint(index, world, world * u.scale), index != 0u);
    let coverage = select(color.a, dot(color.rgb, vec3(0.2126, 0.7152, 0.0722)), (u32(input.mask_params.y) & 1u) != 0u);
    // Match the scalar alpha channel of the raster mask target, including its
    // finite source box and the attachment format's alpha precision.
    let inside = all(world >= input.mask_bounds.xy) && all(world < input.mask_bounds.xy + input.mask_bounds.zw);
    let alpha = clamp(coverage * input.mask_params.z, 0.0, 1.0);
    let quantum = max(input.mask_params.w, 1.0);
    let stored = select(alpha, round(alpha * quantum) / quantum, input.mask_params.w > 0.0);
    let value = select(stored, 1.0 - stored, input.mask_params.y >= 2.0);
    return select(0.0, value, inside);
}
