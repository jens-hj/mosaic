// Variance-corrected reduction and separable Gaussian blur. Large radii are
// reduced until sigma <= 2 texels, bounding each axis to a handful of taps.
//
// A pass may reduce on the way in: `params.z` is the box it averages per
// target texel, a power of two. The reduce pass does nothing else; the
// horizontal pass reduces while it blurs, so the last reduction costs no pass
// of its own (see `BlurPasses`).

struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var linear_clamp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    // (sigma at the target level, horizontal flag, reduction, normalization).
    @location(0) @interpolate(flat) params: vec4<f32>,
    // For sigma <= 2 the six neighboring weights fit in two varyings.
    @location(1) @interpolate(flat) near: vec4<f32>,
    @location(2) @interpolate(flat) far: vec4<f32>,
};

// The target rectangle as two triangles, so only its own texels are shaded.
var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
);

@vertex
fn vs_main(
    @builtin(vertex_index) vi: u32,
    @location(0) params: vec4<f32>,
    @location(1) rect: vec4<f32>,
) -> VsOut {
    // Mip extents round down, so a level reduced by `params.z` is exactly
    // this size.
    let dims = max(
        floor(vec2<f32>(textureDimensions(source)) / max(params.z, 1.0)),
        vec2<f32>(1.0),
    );
    let pixel = rect.xy + CORNERS[vi] * (rect.zw - rect.xy);
    var out: VsOut;
    let ndc = pixel / dims * 2.0 - vec2<f32>(1.0);
    out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
    let sigma = max(params.x, 0.0);
    let radius = min(i32(ceil(3.0 * sigma)), 24);
    var normalization = 1.0;
    for (var x = 1; x <= radius; x++) {
        normalization += 2.0 * gaussian_weight(f32(x), sigma);
    }
    out.params = vec4<f32>(params.xyz, normalization);
    var weights: array<f32, 6>;
    for (var x = 1; x <= min(radius, 6); x++) {
        weights[x - 1] = gaussian_weight(f32(x), sigma) / normalization;
    }
    out.near = vec4<f32>(weights[0], weights[1], weights[2], weights[3]);
    out.far = vec4<f32>(weights[4], weights[5], 0.0, 0.0);
    return out;
}

// The mean of the `size` x `size` source block whose top-left texel corner is
// `origin`. `size` is a power of two of at least 2, so the block splits into
// 2x2 groups, and one bilinear tap at a group's shared corner returns that
// group's exact average.
fn block_mean(origin: vec2<f32>, size: i32, dims: vec2<f32>) -> vec4<f32> {
    let half = size / 2;
    var color = vec4<f32>(0.0);
    for (var y = 0; y < half; y++) {
        for (var x = 0; x < half; x++) {
            let corner = origin + vec2<f32>(f32(2 * x + 1), f32(2 * y + 1));
            color += textureSampleLevel(source, linear_clamp, corner / dims, 0.0);
        }
    }
    return color / f32(half * half);
}

fn reduction(params: vec4<f32>) -> i32 {
    return clamp(i32(round(params.z)), 1, 16);
}

@fragment
fn fs_downsample(in: VsOut) -> @location(0) vec4<f32> {
    let size = reduction(in.params);
    let dims = vec2<f32>(textureDimensions(source));
    return block_mean(floor(in.pos.xy) * f32(size), size, dims);
}

fn gaussian_weight(x: f32, sigma: f32) -> f32 {
    return exp(-(x * x) / max(2.0 * sigma * sigma, 1e-6));
}

// Two adjacent weights share a bilinear sample on each side of the center.
fn paired_blur(
    uv: vec2<f32>, axis: vec2<f32>, dims: vec2<f32>, first: f32, weights: vec2<f32>,
) -> vec4<f32> {
    let weight = weights.x + weights.y;
    if (weight <= 0.0) { return vec4<f32>(0.0); }
    let offset = (first * weights.x + (first + 1.0) * weights.y) / weight;
    let delta = axis * offset / dims;
    return (textureSampleLevel(source, linear_clamp, uv + delta, 0.0)
          + textureSampleLevel(source, linear_clamp, uv - delta, 0.0)) * weight;
}

@fragment
fn fs_blur(in: VsOut) -> @location(0) vec4<f32> {
    let sigma = max(in.params.x, 0.0);
    let radius = min(i32(ceil(3.0 * sigma)), 24);
    let normalization = in.params.w;
    let dims = vec2<f32>(textureDimensions(source));
    let axis = select(vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), in.params.y > 0.5);
    let size = reduction(in.params);
    if (size > 1) {
        // Each tap is the block a target texel reduces, one target texel
        // apart. Neighbouring blocks share no bilinear footprint, so taps are
        // not paired here; the blocks themselves are what make this pass
        // cheaper than reducing first.
        let origin = floor(in.pos.xy) * f32(size);
        let step = axis * f32(size);
        var color = block_mean(origin, size, dims) / normalization;
        for (var x = 1; x <= radius; x++) {
            let weight = gaussian_weight(f32(x), sigma) / normalization;
            color += (block_mean(origin + step * f32(x), size, dims)
                    + block_mean(origin - step * f32(x), size, dims)) * weight;
        }
        return color;
    }

    let uv = in.pos.xy / dims;
    var color = textureSampleLevel(source, linear_clamp, uv, 0.0) / normalization;
    if (radius <= 6) {
        color += paired_blur(uv, axis, dims, 1.0, in.near.xy);
        if (radius > 2) { color += paired_blur(uv, axis, dims, 3.0, in.near.zw); }
        if (radius > 4) { color += paired_blur(uv, axis, dims, 5.0, in.far.xy); }
        return color;
    }
    // Combining weights at their weighted-average offset lets one bilinear
    // sample reproduce each adjacent texel pair.
    for (var first = 1; first <= radius; first += 2) {
        let second = min(first + 1, radius);
        let a = gaussian_weight(f32(first), sigma) / normalization;
        var b = 0.0;
        if (second != first) { b = gaussian_weight(f32(second), sigma) / normalization; }
        color += paired_blur(uv, axis, dims, f32(first), vec2<f32>(a, b));
    }
    return color;
}
