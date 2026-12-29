// This file is not compiled verbatim: `backdrop_source` in lib.rs fills in
// the lighting and refraction constants below from `mosaic_render`'s reference
// values first, so the CPU and GPU paths cannot drift apart — the same
// arrangement `paint_source` uses for the Oklab matrices.

struct Uniforms {
    viewport: vec2<f32>,
    scale: f32,
    _pad: f32,
    region: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var linear_clamp: sampler;

// The specular exponent range a material's gloss maps onto; see
// `mosaic_render::gloss_exponent`.
const GLOSS_EXP_MIN: f32 = LIGHT_GLOSS_EXP_MIN;
const GLOSS_EXP_MAX: f32 = LIGHT_GLOSS_EXP_MAX;
// How far a spot's penumbra eases in from the cone's edge; see
// `mosaic_render::spot_attenuation`.
const SPOT_PENUMBRA: f32 = LIGHT_SPOT_PENUMBRA;
// Fractional spread of `(index - 1.0)` across RGB wavelengths at full
// dispersion; see `mosaic_render::REFRACTION_DISPERSION_SPREAD`.
const DISPERSION_SPREAD: f32 = REFRACTION_DISPERSION_SPREAD;
const PI: f32 = 3.14159265;

struct Params {
    bounds: vec4<f32>,
    radii: vec4<f32>,
    exps: vec4<f32>,
    rotation: vec4<f32>,
    // (scale, translate.x, translate.y, _).
    transform: vec4<f32>,
    clip_bounds: vec4<f32>,
    clip_radii: vec4<f32>,
    clip_exps: vec4<f32>,
    clip_rotation: vec4<f32>,
    refraction: vec4<f32>,
    displacement: vec4<f32>,
    uniform0: vec4<f32>,
    uniform1: vec4<f32>,
    uniform2: vec4<f32>,
    uniform3: vec4<f32>,
    // (light count, gloss, dispersion, _). Outside diffuse energy is a shape spill.
    lighting: vec4<f32>,
    // Four slots per light, up to four lights:
    //   a = (pos.xy, height, kind: 0 point / 1 directional / 2 spot)
    //   b = (toward-light dir.xyz | aim.xy + cos of the cone half-angle,
    //        reach px — 0 for no cutoff)
    //   c = (linear rgb pre-scaled by intensity, rim wrap)
    //   d = (sin of the source's angular radius, _, _, _)
    lights: array<vec4<f32>, 16>,
};
@group(2) @binding(0) var<storage, read> params_buffer: array<Params>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) world: vec2<f32>,
    @location(1) @interpolate(flat) params_index: u32,
};

// The bounds as two triangles, so only texels inside them are shaded.
fn quad_corner(vi: u32) -> vec2<f32> {
    let right = vi == 1u || vi == 2u || vi == 4u;
    let bottom = vi == 2u || vi == 4u || vi == 5u;
    return select(vec2<f32>(0.0), vec2<f32>(1.0), vec2<bool>(right, bottom));
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) params_index: u32) -> VsOut {
    let params = params_buffer[params_index];
    let corner = quad_corner(vi);
    // Rasterize only the rotated outline's conservative AABB. The source halo
    // is sampled outside this box, but only pixels inside the mask are output.
    let c = abs(params.rotation.x);
    let s = abs(params.rotation.y);
    let extent = vec2<f32>(c * params.bounds.z + s * params.bounds.w,
                           s * params.bounds.z + c * params.bounds.w);
    var lo = max(params.bounds.xy - extent - vec2<f32>(1.0 / u.scale), vec2<f32>(0.0));
    var hi = min(params.bounds.xy + extent + vec2<f32>(1.0 / u.scale), u.viewport);
    if (params.clip_rotation.z > 0.5 && params.clip_rotation.z < 1.5) {
        let cc = abs(params.clip_rotation.x);
        let cs = abs(params.clip_rotation.y);
        let clip_extent = vec2<f32>(cc * params.clip_bounds.z + cs * params.clip_bounds.w,
                                    cs * params.clip_bounds.z + cc * params.clip_bounds.w);
        lo = max(lo, params.clip_bounds.xy - clip_extent - vec2<f32>(1.0 / u.scale));
        hi = min(hi, params.clip_bounds.xy + clip_extent + vec2<f32>(1.0 / u.scale));
    }
    hi = max(hi, lo);
    let world = lo + corner * (hi - lo);
    let ndc = world / u.viewport * 2.0 - vec2<f32>(1.0);
    return VsOut(vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0), world, params_index);
}

fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (abs(n - 2.0) < 0.0001) { return length(v); }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

// Analytic signed distance + unit outward normal for superellipse rounded boxes,
// matching `shape.wgsl`'s `sd_shape` 1:1 so corners never suffer 2x2-quad `dpdx/dpdy`
// blockiness or un-normalized squircle gradient errors.
fn field_grad(p: vec2<f32>, half_size: vec2<f32>, radii: vec4<f32>, exps: vec4<f32>) -> vec3<f32> {
    var r: f32;
    var n: f32;
    if (p.x >= 0.0) {
        if (p.y >= 0.0) { r = radii.z; n = exps.z; } else { r = radii.y; n = exps.y; }
    } else {
        if (p.y >= 0.0) { r = radii.w; n = exps.w; } else { r = radii.x; n = exps.x; }
    }
    r = min(r, min(half_size.x, half_size.y));
    let sp = vec2<f32>(select(-1.0, 1.0, p.x >= 0.0), select(-1.0, 1.0, p.y >= 0.0));
    let q = abs(p) - half_size + vec2<f32>(r);
    let m = max(q, vec2<f32>(0.0));

    var raw: f32;
    var g_abs: vec2<f32>;
    if (m.x > 0.0 && m.y > 0.0) {
        if (abs(n - 2.0) < 0.0001) {
            let p_norm = length(m);
            raw = p_norm - r;
            g_abs = m / max(p_norm, 1e-6);
        } else {
            let e = select(0.0, 0.5, n < 1.0);
            let p_norm = pnorm(m, n);
            let inv = pow(max(p_norm, 1e-6), 1.0 - n);
            raw = p_norm - r;
            g_abs = vec2<f32>(inv * pow(max(m.x, e), n - 1.0), inv * pow(max(m.y, e), n - 1.0));
        }
    } else {
        raw = (m.x + m.y) - r + min(max(q.x, q.y), 0.0);
        if (m.x > 0.0) {
            g_abs = vec2<f32>(1.0, 0.0);
        } else if (m.y > 0.0) {
            g_abs = vec2<f32>(0.0, 1.0);
        } else if (q.x > q.y) {
            g_abs = vec2<f32>(1.0, 0.0);
        } else {
            g_abs = vec2<f32>(0.0, 1.0);
        }
    }
    let glen = max(length(g_abs), 1e-6);
    let dist = raw / glen;
    let normal_local = (g_abs / glen) * sp;
    return vec3<f32>(dist, normal_local.x, normal_local.y);
}

fn field(p: vec2<f32>, half_size: vec2<f32>, radii: vec4<f32>, exps: vec4<f32>) -> f32 {
    return field_grad(p, half_size, radii, exps).x;
}

// Snell deflection tangent without inverse trig:
// tan(i - r) = (tan(i) - tan(r)) / (1 + tan(i) * tan(r)).
fn snell_deflection_tan(incident_tan: f32, incident_sin: f32, index: f32) -> f32 {
    let refracted_sin = incident_sin / max(index, 1.0001);
    let refracted_cos = sqrt(max(1.0 - refracted_sin * refracted_sin, 1e-6));
    let refracted_tan = refracted_sin / refracted_cos;
    return (incident_tan - refracted_tan)
        / max(1.0 + incident_tan * refracted_tan, 1e-6);
}

// `sample_px` is a continuous coordinate where texel `i` spans `[i, i + 1)`,
// matching fragment centers at `k + 0.5`: identity lookups land on exact
// texel centers without softening, while fractional scale, refraction, and
// displacement coordinates filter smoothly.
fn sample_backdrop(
    sample_logical: vec2<f32>,
    scale: f32,
    downsample: f32,
    dims: vec2<f32>,
) -> vec4<f32> {
    let sample_px = sample_logical * scale / downsample;
    return textureSampleLevel(source, linear_clamp, sample_px / dims, 0.0);
}

// The preset bezel profile's slope, sampled on the normalized band (x = 0 at
// the outer rim, 1 at the inner edge). Mirrors `SurfaceProfile::derivative`,
// pinned by `profile_slope_matches_surface_profile_derivative`; refraction
// and lighting share it so they always read the same surface.
fn profile_slope(x: f32, preset: f32) -> f32 {
    var derivative = 2.0 * (1.0 - x);
    if (preset > 1.5 && preset < 2.5) { derivative = 2.0 * x; }
    if (preset >= 2.5) { derivative = 3.14159265 * cos(3.14159265 * x); }
    if (preset >= 3.5) {
        // Slope of a fourth-power dome. Clamp the ideal vertical tangent
        // at the outside edge so refraction remains finite and stable.
        let v = clamp(1.0 - x, 0.0, 0.999);
        let root = max(1.0 - v * v * v * v, 0.0);
        // root^(3/4), expressed with square roots to avoid a general pow in
        // the hottest fragment path.
        let denominator = sqrt(root) * sqrt(sqrt(root));
        derivative = v * v * v / max(denominator, 0.001);
    }
    if (preset >= 4.5) { derivative = -derivative; }
    return derivative;
}

// The canonical distance falloff; mirrors `mosaic_render::light_falloff`, so
// a light's bezel highlight fades exactly with the pool its flat lowering
// bakes into gradient stops.
fn light_falloff(dist: f32, reach: f32) -> f32 {
    let r2 = reach * reach;
    if (r2 <= 1e-7) { return 0.0; }
    let x = clamp(1.0 - (dist * dist) / r2, 0.0, 1.0);
    return x * x;
}

// Mirrors `mosaic_render::spot_attenuation`: 1 on the cone's axis, easing to
// 0 at its edge over the penumbra.
fn spot_attenuation(cos_angle: f32, cos_cone: f32) -> f32 {
    let inner = cos_cone + (1.0 - cos_cone) * SPOT_PENUMBRA;
    let t = clamp((cos_angle - cos_cone) / max(inner - cos_cone, 1e-6), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

// Mirrors `mosaic_render::sheen`. The floor keeps `pow` off zero, where
// non-integer exponents can return NaN.
fn sheen(n_dot_l: f32, exponent: f32) -> f32 {
    return pow(max(n_dot_l, 1e-4), exponent);
}

// Mirrors `mosaic_render::spread_lobe`: widen the highlight by the source's
// own angular size before the material's lobe shapes it. `cos(psi - sigma)`,
// expanded so no inverse trig is needed, clamped to 1 inside the source's
// disc. At sigma = 0 it returns `n_dot_l` untouched.
fn spread_lobe(n_dot_l: f32, sin_spread: f32) -> f32 {
    let cos_spread = sqrt(max(1.0 - sin_spread * sin_spread, 0.0));
    if (n_dot_l >= cos_spread) {
        return 1.0;
    }
    let sin_psi = sqrt(max(1.0 - n_dot_l * n_dot_l, 0.0));
    return n_dot_l * cos_spread + sin_psi * sin_spread;
}

// Mirrors `mosaic_render::wrap_window`: the azimuthal profile of a wrapped
// rim light — flat across the arc's core, easing to exactly zero at its end.
// `light_falloff` is flat at both ends, so the core takes no crease and the
// end takes no rim; a zero reach lights nothing, so `falloff = 0` needs no
// special case to cut hard.
fn wrap_window(alpha: f32, wrap: f32, falloff: f32) -> f32 {
    let extent = clamp(wrap, 0.0, 1.0) * PI;
    let core = extent * (1.0 - clamp(falloff, 0.0, 1.0));
    if (alpha <= core) {
        return 1.0;
    }
    return light_falloff(alpha - core, extent - core);
}

// Interleaved gradient noise — the same distribution `paint_noise` uses in
// the draw pipelines.
fn backdrop_noise(p: vec2<f32>) -> f32 {
    return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

struct FieldContext {
    uv: vec2<f32>,
    position: vec2<f32>,
    size: vec2<f32>,
    sdf: f32,
    normal: vec2<f32>,
};

fn displacement_field(p: FieldContext, uniforms: mat4x4<f32>) -> vec2<f32> {
    return vec2<f32>(0.0); // FIELD_EXPRESSION
}

fn surface_program(x: f32, uniforms: mat4x4<f32>) -> f32 {
    return 0.0; // SURFACE_EXPRESSION
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let params = params_buffer[in.params_index];
    let center = params.bounds.xy;
    let half_size = params.bounds.zw;
    let rel = in.world - center;
    let c = params.rotation.x;
    let s = params.rotation.y;
    let local = vec2<f32>(c * rel.x + s * rel.y, -s * rel.x + c * rel.y);
    let inset = 0.0; // CONTOUR_FIELD
    let fg = field_grad(local, half_size, params.radii, params.exps);
    let d = fg.x + inset;
    // Rotate analytic local unit outward normal back into screen space:
    // smooth per-pixel normal with zero 2x2-quad `dpdx/dpdy` stair-stepping!
    let grad_d = vec2<f32>(c * fg.y - s * fg.z, s * fg.y + c * fg.z);
    let aa = 1.0 / max(u.scale, 1e-4);
    if (d > aa) { return vec4<f32>(0.0); }
    var mask = clamp(0.5 - d / aa, 0.0, 1.0);
    // The clip SDF, only where there is a clip. It used to be evaluated on
    // every fragment because its filter width came from a derivative, and
    // Tint rejects a `dpdx` that an earlier non-uniform return can skip — but
    // it does not need one: both fields are unit-gradient distances in logical
    // pixels under the same screen transform, so `aa` measures one screen
    // pixel for either. With the derivative gone the whole block moves behind
    // the flag, and an unclipped backdrop stops paying for a second `field`.
    if (params.clip_rotation.z > 0.5) {
        let clip_rel = in.world - params.clip_bounds.xy;
        let cc = params.clip_rotation.x;
        let cs = params.clip_rotation.y;
        let clip_local = vec2<f32>(cc * clip_rel.x + cs * clip_rel.y, -cs * clip_rel.x + cc * clip_rel.y);
        let clip_d_raw = field(clip_local, params.clip_bounds.zw, params.clip_radii, params.clip_exps);
        let clip_d = select(clip_d_raw, -clip_d_raw, params.clip_rotation.z > 1.5);
        if (clip_d > aa) { return vec4<f32>(0.0); }
        mask *= clamp(0.5 - clip_d / aa, 0.0, 1.0);
    }

    let factor = max(params.transform.x, 1e-5);
    // Positive translation moves the visible sampled image in the same
    // direction as normal translation, hence subtracting it from the lookup.
    let in_bezel = params.refraction.x > 0.0 && d <= max(0.0 /* RIM_LIMIT */, aa) && d >= -params.refraction.x;
    // Average the profile slope across one physical pixel footprint `[d - 0.5*aa, d + 0.5*aa]`
    // so the quartic dome's near-vertical tangent at `x = 0` never aliases into bright 1px dots
    // around curved corners!
    let bz = max(params.refraction.x, 1e-5);
    let dx_px = 0.5 * aa / bz;
    let bezel_x = clamp(-d / bz, dx_px, 1.0);
    var surface_slope = 0.0;
    if (in_bezel) {
        var slope = 0.0;
        if (params.refraction.w > 5.5) {
            let surface_uniforms = mat4x4<f32>(
                vec4<f32>(params.uniform0.zw, 0.0, 0.0),
                vec4<f32>(params.uniform1.zw, 0.0, 0.0),
                vec4<f32>(params.uniform2.zw, 0.0, 0.0),
                vec4<f32>(params.uniform3.zw, 0.0, 0.0),
            );
            let eps = max(1.0 / 1024.0, dx_px);
            let h1 = surface_program(clamp(bezel_x + eps, 0.0, 1.0), surface_uniforms);
            let h0 = surface_program(clamp(bezel_x - eps, 0.0, 1.0), surface_uniforms);
            slope = (h1 - h0) / (2.0 * eps);
        } else {
            let x_a = clamp(bezel_x - 0.5 * dx_px, dx_px, 1.0);
            let x_b = clamp(bezel_x + 0.5 * dx_px, dx_px, 1.0);
            slope = 0.5 * (profile_slope(x_a, params.refraction.w) + profile_slope(x_b, params.refraction.w));
        }
        surface_slope = slope * params.refraction.y / bz;
    }
    var refract_offset = vec2<f32>(0.0);
    var refract_offset_r = vec2<f32>(0.0);
    var refract_offset_b = vec2<f32>(0.0);
    let dispersion = params.lighting.z;
    if (in_bezel) {
        let incident_tan = abs(surface_slope);
        let incident_cos = inverseSqrt(1.0 + incident_tan * incident_tan);
        let incident_sin = incident_tan * incident_cos;
        let index = max(params.refraction.z, 1.0001);
        let screen_normal = normalize(grad_d);
        // A sharp bezel makes the refraction branch discontinuous at its
        // outer edge: the convex profile starts at maximum slope immediately
        // inside an undisplaced pixel. Fade both bezel boundaries over the
        // SDF antialias width so that jump cannot expose a one-pixel strip of
        // distant backdrop (often mistaken for transparent/clear sampling).
        let outer_edge_fade = smoothstep(0.0, aa, -d);
        let inner_edge_distance = d + params.refraction.x;
        let inner_edge_fade = smoothstep(0.0, aa, inner_edge_distance);
        // A downward view ray entering glass (n > 1) through an outward-tilted
        // surface normal (+screen_normal * sin(i), cos(i)) refracts inward
        // along (-screen_normal * sin(i - r), -cos(i - r)), sampling the
        // backdrop at P - thickness * tan(i - r) * screen_normal so a raised
        // dome magnifies interior content outward and agrees with the lighting
        // pass's outward surface normal.
        let signed_dir = -screen_normal
            * (params.refraction.y * sign(surface_slope) * outer_edge_fade * inner_edge_fade);
        refract_offset = signed_dir * snell_deflection_tan(incident_tan, incident_sin, index);
        if (dispersion > 0.0) {
            let spread = clamp(dispersion, 0.0, 1.0) * DISPERSION_SPREAD;
            let delta_n = (index - 1.0) * spread;
            let index_r = max(index - delta_n, 1.0001);
            let index_b = index + delta_n;
            refract_offset_r = signed_dir * snell_deflection_tan(incident_tan, incident_sin, index_r);
            refract_offset_b = signed_dir * snell_deflection_tan(incident_tan, incident_sin, index_b);
        }
    }
    var field_offset = vec2<f32>(0.0);
    if (params.displacement.x > 0.0) {
        let normal = normalize(grad_d);
        let p = FieldContext(in.world / u.viewport, local, half_size * 2.0, d, normal);
        let uniforms = mat4x4<f32>(params.uniform0, params.uniform1, params.uniform2, params.uniform3);
        let raw = displacement_field(p, uniforms);
        let magnitude = length(raw);
        field_offset = select(raw, raw / magnitude, magnitude > 1.0) * params.displacement.x;
    }
    let base_logical = center + (in.world - center - params.transform.yz) / factor + field_offset;
    // A blurred source may live at a variance-preserving reduced level.
    let downsample = max(params.rotation.z, 1.0);
    let dims = vec2<f32>(textureDimensions(source));
    var color = sample_backdrop(base_logical + refract_offset, u.scale, downsample, dims);
    if (in_bezel && dispersion > 0.0) {
        let color_r = sample_backdrop(base_logical + refract_offset_r, u.scale, downsample, dims);
        let color_b = sample_backdrop(base_logical + refract_offset_b, u.scale, downsample, dims);
        let alpha = clamp(
            max((color_r.a + color.a + color_b.a) / 3.0, max(color_r.r, max(color.g, color_b.b))),
            0.0,
            1.0,
        );
        color = vec4<f32>(color_r.r, color.g, color_b.b, alpha);
    }

    // SAMPLING_FIELD
    // Surface lighting on the refractive surface — the bezel and the plateau it
    // encloses. The band and the surface slope are the refraction's own, so the
    // highlight sits exactly on the lensing it decorates, and the plateau is
    // the same profile at slope 0: its normal is `(0, 0, 1)`, so `N·L` is the
    // light's own height and a point or spot source pools on it the way it
    // pools on any flat surface. A directional source has no such variation and
    // does lay a constant term across the plateau, but it is `sheen(sin θ)` —
    // negligible until the light is nearly overhead, which is the one elevation
    // at which a flat sheet genuinely should sheen. Only a chain with no
    // refraction at all — displace-only — has no surface to light.
    //
    // The glint lands where the bezel's normal aims at the bulb (`N·L`), not
    // where it would mirror the viewer into it: a light at elevation θ lights
    // the point of the profile tilted `90° − θ`, so height walks the highlight
    // from the outer rim (grazing) to the top of the curve (overhead). A true
    // halfway vector against this fixed orthographic view can only ever reach
    // normals tilted 45° or less, which on a typical bezel is a sub-pixel
    // sliver at the inner edge — height would appear to do nothing.
    if (params.lighting.x > 0.5 && params.refraction.x > 0.0 && d <= aa) {
        let x = bezel_x;
        let slope = surface_slope;
        // Smooth per-pixel analytic outward normal (`grad_d` is already unit length).
        let out = grad_d;
        let cos_tilt = inverseSqrt(slope * slope + 1.0);
        let sin_tilt = slope * cos_tilt;
        let exponent = exp2(mix(GLOSS_EXP_MIN, GLOSS_EXP_MAX, params.lighting.y));
        // Concave and lip profiles meet the plateau at a hard slope break, so
        // the band's inner fifth eases into it. Blending toward the plateau's
        // own `N·L` rather than toward zero needs no seam term to scale it: a
        // profile that lands flat at the inner edge — dome, cove, convex — has
        // the same `N·L` on both sides, so the blend is a no-op there and the
        // glint an overhead light puts at the inner edge survives intact.
        // Past the inner edge `x` holds at 1, so the plateau is all plateau.
        let plateau = smoothstep(0.8, 1.0, x);
        let frag = vec3<f32>(in.world, 0.0);
        var lit = vec3<f32>(0.0);
        let count = u32(params.lighting.x);
        for (var i = 0u; i < 4u; i = i + 1u) {
            if (i >= count) { break; }
            let a = params_buffer[in.params_index].lights[i * 4u];
            let b = params_buffer[in.params_index].lights[i * 4u + 1u];
            let energy = params_buffer[in.params_index].lights[i * 4u + 2u];
            let shape = params_buffer[in.params_index].lights[i * 4u + 3u];
            var light_dir = vec3<f32>(0.0, 0.0, 1.0);
            var attenuation = 1.0;
            if (a.w < 0.5) {
                // Point: toward the bulb. A reach of zero means the author
                // gave none, and a highlight takes no cutoff of its own — the
                // radius that sizes a flat pool has no say in how much of a
                // rim glints. Given one, it clips by the same falloff the
                // pool bakes into its gradient stops.
                light_dir = normalize(vec3<f32>(a.xy, a.z) - frag);
                if (b.w > 0.0) {
                    attenuation = light_falloff(distance(a.xy, in.world), b.w);
                }
            } else if (a.w < 1.5) {
                // Directional: parallel rays, nothing to fall off over.
                light_dir = b.xyz;
            } else {
                // Spot: a point light gated by its cone around the aim axis.
                let pos = vec3<f32>(a.xy, a.z);
                light_dir = normalize(pos - frag);
                let axis = normalize(vec3<f32>(b.xy, 0.0) - pos);
                attenuation = spot_attenuation(dot(-light_dir, axis), b.z);
                if (b.w > 0.0) {
                    attenuation *= light_falloff(distance(a.xy, in.world), b.w);
                }
            }
            // `N·L` factors into an elevation term and an azimuth term:
            //   N·L = sin(tilt)·cos(θ)·az + cos(tilt)·sin(θ)
            // where θ is the light's elevation (light_dir.z = sin θ, and the
            // length of its planar part is cos θ) and `az` is how squarely the
            // rim faces the light's compass direction. Elevation is what puts
            // the glint at a radius; azimuth is what confines it to the side
            // the light rakes in from, and is why a low light cannot reach the
            // far rim at any gloss.
            let cos_elev = length(light_dir.xy);
            let az = select(
                1.0,
                dot(out, light_dir.xy / cos_elev),
                cos_elev > 1e-5,
            );
            // A negative wrap is the author saying nothing: keep the azimuth
            // physical, and this is the plain `dot(normal, light_dir)`.
            var n_dot_l = sin_tilt * cos_elev * az + cos_tilt * light_dir.z;
            var window = 1.0;
            if (energy.w >= 0.0) {
                // Wrapped: the azimuth is no longer the dot product's to
                // decide. Take `N·L` at the azimuth the tilt faces — so the
                // rim glints at one radius all the way round — and let the
                // window alone say how far the arc reaches and how it ends.
                // That separation is the whole point: elevation places the
                // glint, wrap extends it, falloff finishes it, and none of
                // them trade against the others.
                //
                // An inward-tilting profile faces *away* from the source, so
                // the azimuth it catches the light on is the opposite one, and
                // `N·L` there is the tilt's magnitude. Mirror the window with
                // it, and the arc lands on the rim that actually glints: a
                // cove takes the light opposite its `angle`, and a lip, which
                // tilts both ways across the band, splits its arc between the
                // two sides. Overhead has no azimuth to mirror.
                var facing = 1.0;
                if (cos_elev > 1e-5 && sin_tilt < 0.0) { facing = -1.0; }
                n_dot_l = abs(sin_tilt) * cos_elev + cos_tilt * light_dir.z;
                window = wrap_window(
                    acos(clamp(az * facing, -1.0, 1.0)),
                    energy.w,
                    shape.y,
                );
                // A rim's arc is an azimuth around a rim, and the plateau has
                // none — windowing it would carve the pool into a wedge. Open
                // the window as the band eases into the plateau.
                window = mix(window, 1.0, plateau);
            }
            // Ease into the plateau's own `N·L`: slope 0, so the normal is
            // `(0, 0, 1)` and only the light's height feeds it.
            n_dot_l = mix(n_dot_l, light_dir.z, plateau);
            // Size first, then sharpness: the source's disc sets how wide the
            // highlight holds at full strength, gloss how fast it leaves.
            let spec = sheen(spread_lobe(n_dot_l, shape.x), exponent) * window;
            lit += energy.rgb * spec * attenuation;
        }
        // Dither the contribution: a tight highlight ramps through the deep
        // shadows where 8-bit banding is most visible.
        let amp = sqrt(max(lit, vec3<f32>(1e-4))) / 255.0;
        lit = max(lit + amp * (backdrop_noise(in.pos.xy) - 0.5), vec3<f32>(0.0));
        // Added energy, coverage untouched; the single mask multiply below
        // applies coverage once to the lit result.
        color = vec4<f32>(color.rgb + lit, color.a);
    }
    return color * mask;
}
