// Boxes never need open-path end caps, path storage or spill lighting.
// Keep the square, flat-paint variant free of corner and paint evaluation.
fn box_distance(p: vec2<f32>, half_size: vec2<f32>) -> f32 {
    let q = abs(p) - half_size;
    return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
}

fn box_coverage(in: VsOut, d: f32, square: bool) -> f32 {
    // `d` is already a normalized logical-pixel signed distance (`|∇d| == 1`), so exact
    // 1-physical-pixel AA avoids 2x2-quad `dpdx/dpdy` fluctuation around tight rounded corners.
    let aa = 1.0 / max(u.scale, 1e-4);
    var coverage = clamp(0.5 - d / aa, 0.0, 1.0);
    if (!square && in.rot_misc.z > 1.5) {
        coverage = 1.0 - smoothstep(0.0, max(in.params.x, 1e-3), d - in.params.y);
    } else if (in.rot_misc.z > 0.5) {
        let band = abs(d - in.params.x) - in.params.y * 0.5;
        coverage = clamp(0.5 - band / aa, 0.0, 1.0);
        let edges = u32(in.params.z + 0.5);
        if (edges != 15u) {
            let edge_distance = abs(in.local) - in.half_size;
            var edge = select(4u, 8u, in.local.y >= 0.0);
            if (edge_distance.x > edge_distance.y) {
                edge = select(1u, 2u, in.local.x >= 0.0);
            }
            if ((edges & edge) == 0u) {
                coverage = 0.0;
            }
        }
    }
    if (in.clip_rot.z > 0.5) {
        let rel = in.world - in.clip_bounds.xy;
        let local = vec2<f32>(in.clip_rot.x * rel.x + in.clip_rot.y * rel.y,
            -in.clip_rot.y * rel.x + in.clip_rot.x * rel.y);
        var clipped: f32;
        if (square) {
            clipped = box_distance(local, in.clip_bounds.zw);
        } else {
            clipped = signed_distance(sd_shape(local, in.clip_bounds.zw, in.clip_radii, in.clip_exps));
        }
        coverage *= clamp(0.5 - clipped / aa, 0.0, 1.0);
    }
    return coverage;
}

@fragment
fn fs_solid_box(in: VsOut) -> @location(0) vec4<f32> {
    return in.color * box_coverage(in, box_distance(in.local, in.half_size), true);
}

@fragment
fn fs_box(in: VsOut) -> @location(0) vec4<f32> {
    let d = signed_distance(sd_shape(in.local, in.half_size, in.radii, in.exps));
    let coverage = box_coverage(in, d, false);
    // Strokes typically cover very little of their bounding rectangle.
    if (coverage <= 0.0) {
        return vec4<f32>(0.0);
    }
    if (in.params.w > 0.0) {
        return sample_paint(u32(in.params.w), in.world, in.pos.xy + u.region.xy * u.scale) * coverage;
    }
    return in.color * coverage;
}
