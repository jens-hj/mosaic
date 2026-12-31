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
// Fractional spread of `(index - 1.0)` across RGB wavelengths at full
// dispersion; see `mosaic_render::REFRACTION_DISPERSION_SPREAD`.
const DISPERSION_SPREAD: f32 = REFRACTION_DISPERSION_SPREAD;
const PI: f32 = 3.14159265;

// Plain displacement programs need no clipping, refraction or surface material.
const DISPLACEMENT_ONLY: bool = false;

// CLIP_MODULE

struct Params {
    marks: vec4u,
    bounds: vec4<f32>,
    radii: vec4<f32>,
    exps: vec4<f32>,
    rotation: vec4<f32>,
    // (scale, translate.x, translate.y, material index or zero for legacy glass).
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
    // (light count, gloss, dispersion, ease_px). Outside diffuse energy is a shape spill.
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
    if (!DISPLACEMENT_ONLY && params.clip_rotation.z > 0.5 && params.clip_rotation.z < 1.5) {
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

// Mirrors `mosaic_render::sheen`. The floor keeps `pow` off zero, where
// non-integer exponents can return NaN.
fn sheen(n_dot_l: f32, exponent: f32) -> f32 {
    return pow(max(n_dot_l, 1e-4), exponent);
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
    return radial_falloff(alpha - core, extent - core);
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

// Project the central refracted ray into the bowl. Snell scales its
// planar component by 1/index. A finite emitter broadens the focus.
fn focus_lobe(p: vec2f, half_size: vec2f, ray: vec2f, index: f32, spread: f32) -> f32 {
    let radius = min(half_size.x, half_size.y);
    let extent = length(ray) / max(length(ray / half_size), 1e-6);
    let offset = p + ray * (extent * min(1.08 / index, 0.82));
    let width = 0.21 + 0.24 * abs(spread);
    let q = offset / max(width * radius, 1e-5);
    return exp(-0.5 * dot(q, q)) * (0.21 / width) * (0.21 / width);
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
    // Keep the material ID constant so each custom field can compile without
    // contour evaluation, liquid ray tracing or material shading.
    let id = select(u32(params.transform.w), 0u, DISPLACEMENT_ONLY);
    var fg = vec3f(0);
    if (id > 0u) { fg = material_field(id, local, half_size, params.radii, params.exps); }
    else { fg = field_grad(local, half_size, params.radii, params.exps); }
    let d = fg.x + inset;
    let has_liquid = id > 0u && materials[id].liquid.w >= 0.0;
    let contour = id > 0u && materials[id].local.z == 3.0;
    if (contour && has_liquid && abs(d) < 6.0) {
        // A long ray magnifies the jump in normal at a shallow polygon join.
        // Estimate the tangent slope across a four-logical-pixel chord.
        // Keep the original normal at sharp corners and away from the lip.
        let t = vec2f(-fg.z, fg.y);
        let a = contour_field(id, local - 2.0 * t).x - fg.x;
        let b = contour_field(id, local + 2.0 * t).x - fg.x;
        let weight = (1.0 - smoothstep(0.25, 0.5, max(abs(a), abs(b)))) * (1.0 - smoothstep(3.0, 6.0, abs(d)));
        fg = vec3f(fg.x, normalize(fg.yz + t * (0.25 * (b - a) * weight)));
    }
    // Rotate analytic local unit outward normal back into screen space:
    // smooth per-pixel normal with zero 2x2-quad `dpdx/dpdy` stair-stepping!
    let grad_d = vec2<f32>(c * fg.y - s * fg.z, s * fg.y + c * fg.z);
    let aa = 1.0 / max(u.scale, 1e-4);
    var mask = clamp(0.5 - d / aa, 0.0, 1.0);
    if (contour) { mask = smoothstep(-aa, aa, -d); }
    if (!DISPLACEMENT_ONLY && params.clip_rotation.z > 0.5) {
        mask *= clip_coverage(in.world, params.clip_bounds, params.clip_radii, params.clip_exps,
                              params.clip_rotation, i32(params.clip_rotation.w));
    }

    let factor = max(params.transform.x, 1e-5);
    // Positive translation moves the visible sampled image in the same
    // direction as normal translation, hence subtracting it from the lookup.
    let ease_px = params.lighting.w;
    let eased = ease_px > 0.0;
    let band_width = select(params.refraction.x, min(params.refraction.x, min(half_size.x, half_size.y)), eased);
    let in_bezel = !DISPLACEMENT_ONLY && band_width > 0.0 && (!eased || params.refraction.y > 0.0)
        && (has_liquid || d <= max(0.0 /* RIM_LIMIT */, aa)) && d >= -band_width;
    // Average the profile slope across one physical pixel footprint `[d - 0.5*aa, d + 0.5*aa]`
    // so the quartic dome's near-vertical tangent at `x = 0` never aliases into bright 1px dots
    // around curved corners!
    let bz = max(band_width, 1e-5);
    let dx_px = min(0.5 * aa / bz, 1.0);
    // Ease only the profile coordinate. Coverage still follows the signed silhouette.
    let depth = select(-d, length(vec2<f32>(d, ease_px)), eased);
    let bezel_x = clamp(depth / bz, dx_px, 1.0);
    var surface_slope = 0.0;
    if (in_bezel) {
        var slope = 0.0;
        if (params.refraction.w == 8.0 || (id == 0u && params.refraction.w >= 6.0 && params.refraction.w <= 7.0)) {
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
            slope = 0.5 * (height_slope(x_a, params.refraction.w).y + height_slope(x_b, params.refraction.w).y);
        }
        var relief = params.refraction.y;
        if (id > 0u) { relief = materials[id].profile.z; }
        surface_slope = clamp(slope * relief / bz, -256.0, 256.0);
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
        // Keep the physical ray through the covered part of a liquid edge.
        // Fading its offset to zero sweeps the entire inset wall through
        // one pixel, switching off absorption before coverage can fade it.
        let outer_edge_fade = select(smoothstep(0.0, aa, -d), 1.0, eased || has_liquid);
        let inner_edge_distance = d + band_width;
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
    let offset = vec2f(c*refract_offset.x + s*refract_offset.y, c*refract_offset.y - s*refract_offset.x);
    let path = length(vec3f(refract_offset, params.refraction.y));
    let liquid = liquid_mask(id, local, offset, half_size, params.radii, params.exps, aa,
        params.rotation.xy, grad_d, bezel_x, path, params.refraction.y, params.refraction.z);
    if (mask <= 0.0) { return vec4f(0); }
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
    var specular = 1.0;
    var exit_light = vec3f(0.0);
    var through = vec3f(0.0);
    var caustic = 0.0;
    if (id > 0u) {
        let index = params.refraction.z;
        let f = (index - 1.0) / (index + 1.0);
        let cosine = inverseSqrt(1.0 + surface_slope * surface_slope);
        specular = materials[id].response.z * color.a;
        let strength = materials[id].response.w;
        let reflection = strength * schlick(f*f, cosine);
        let shell = exp(materials[id].optics.rgb * path);
        var transmission = shell;
        through = shell * (1.0 - reflection);
        if (has_liquid) {
            transmission *= liquid.transmission;
            exit_light = through * color.a;
            through *= liquid.focus;
        }
        // The undistorted source is the local environment proxy. A neutral
        // uniform field therefore conserves energy at every view angle.
        let profile = materials[id].profile;
        if ((profile.x == 1.0 || profile.x == 4.0 || profile.x == 7.0) && profile.y > 0.0 && profile.z > 0.0 && params.refraction.y > 0.0) {
            caustic = params.lights[3].z * clamp(2.0 * (index - 1.0), 0.0, 1.0);
        }
        var rgb = color.rgb * transmission;
        if (strength > 0.0) {
            let environment = sample_backdrop(base_logical, u.scale, downsample, dims);
            rgb = mix(rgb, environment.rgb * color.a / max(environment.a, 1e-6), reflection);
            specular *= (1.0 - strength) + reflection;
        }
        color = vec4f(rgb, color.a);
    }
    if (!DISPLACEMENT_ONLY && params.lighting.x > 0.5 && (params.refraction.x > 0.0 || id != 0u) && d <= aa) {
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

        var focus = vec3f(0.0);
        var lit = vec3<f32>(0.0);
        let count = u32(params.lighting.x);
        for (var i = 0u; i < 4u; i = i + 1u) {
            if (i >= count) { break; }
            let a = params_buffer[in.params_index].lights[i * 4u];
            let b = params_buffer[in.params_index].lights[i * 4u + 1u];
            let energy = params_buffer[in.params_index].lights[i * 4u + 2u];
            let shape = params_buffer[in.params_index].lights[i * 4u + 3u];
            if (caustic > 0.0) {
                let ray = incident(a, b, center, false);
                let axis = vec2f(c*ray.x + s*ray.y, c*ray.y - s*ray.x);
                focus += energy.rgb * (ray.w * focus_lobe(local, half_size, axis, params.refraction.z, shape.x));
            }
            let light = incident(a, b, in.world, false);
            let light_dir = light.xyz;
            let attenuation = light.w;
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
            var highlight = vec3f(spec * specular);
            if (has_liquid) {
                highlight += exit_light * liquid_light(liquid, vec3f(out * sin_tilt, cos_tilt), light_dir);
            }
            lit += energy.rgb * highlight * attenuation;
        }
        // Dither the contribution: a tight highlight ramps through the deep
        // shadows where 8-bit banding is most visible.
        let amp = sqrt(max(lit, vec3<f32>(1e-4))) / 255.0;
        lit = max(lit + amp * (backdrop_noise(in.pos.xy) - 0.5), vec3<f32>(0.0));
        // Added energy, coverage untouched; the single mask multiply below
        // applies coverage once to the lit result.
        color = vec4<f32>(color.rgb + lit, color.a);
        if (caustic > 0.0) {
            // Spend only the remaining premultiplied headroom, once for all lights.
            let room = max(color.aaa - color.rgb, vec3f(0.0));
            color = vec4f(color.rgb + room * through * (1.0 - exp(-caustic * focus)), color.a);
        }
    }
    return color * mask;
}
