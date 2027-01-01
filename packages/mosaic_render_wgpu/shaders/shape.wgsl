// Mosaic's single SDF shape pipeline.
//
// Every mark — fill, stroke, shadow — is one instanced outline evaluated as a
// signed distance field, anti-aliased analytically from the field's
// screen-space derivative (`fwidth`). One draw call paints a whole scene; a
// per-instance `mode` selects fill / stroke / shadow, and each instance carries
// the current clip shape so masking needs no extra passes.
//
// Which outline an instance draws is a second per-instance selector, `kind`:
// the superellipse rounded box, an ellipse or one of its arcs, or a polyline
// read from a shared point buffer. They differ only in the distance function;
// everything downstream — the stroke band, the shadow falloff, clipping, paint
// resolution, light spill — is written once and works for all of them.

struct Uniforms {
    // Logical-pixel viewport size (physical size / DPI scale factor).
    viewport: vec2<f32>,
    // Physical pixels per logical pixel (DPI scale factor).
    scale: f32,
    // First clip record in `geometry`.
    clip_start: u32,
    region: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

const TAU: f32 = 6.28318530718;

// The low two bits of the integer in clip_rot.w carry the outline kind.
// The remaining bits encode the clip chain head + 1 (zero ends the chain).
const KIND_BOX: f32 = 0.0;
const KIND_ELLIPSE: f32 = 1.0;
const KIND_PATH: f32 = 2.0;

// End caps, matching `instance.rs`. Round is what the distance field already
// gives, so it is the one that needs no work.
const CAP_BUTT: f32 = 0.0;
const CAP_ROUND: f32 = 1.0;
const CAP_SQUARE: f32 = 2.0;

// Corner joins, matching `instance.rs`. Round is the nearest-segment default
// and costs nothing; miter runs a second loop over the outline's vertices.
const JOIN_ROUND: f32 = 0.0;
const JOIN_MITER: f32 = 1.0;

struct Inst {
    // (center.xy, half_size.xy) in logical pixels.
    @location(0) bounds: vec4<f32>,
    // Box: per-corner radii (tl, tr, br, bl). Ellipse: (rx, ry, arc start, arc
    // sweep). Path: (point offset, count, closed, even-odd).
    @location(1) radii: vec4<f32>,
    // Box: per-corner superellipse exponents. Arc and path: (cap, _, _, _).
    @location(2) exps: vec4<f32>,
    // Premultiplied linear RGBA. Unused when `params.w` names a paint stack.
    @location(3) color: vec4<f32>,
    // mode 1 (stroke): (offset, width, edge mask, paint); mode 2 (shadow):
    // (blur, _, _, paint). `.w` is the paint index in every mode — 0 means the
    // instance's `color` is the whole paint (see gradient.wgsl).
    @location(4) params: vec4<f32>,
    // (cos, sin, mode, padding) — mode 0 fill / 1 stroke / 2 shadow.
    @location(5) rot_misc: vec4<f32>,
    // Inline clip. Negative exps.x tags a retained field in radii.x.
    @location(6) clip_bounds: vec4<f32>,
    @location(7) clip_radii: vec4<f32>,
    @location(8) clip_exps: vec4<f32>,
    // (cos, sin, has_clip + inverted, kind + 4 * (head + 1)).
    @location(9) clip_rot: vec4<f32>,
    @location(10) spill_a: vec4<f32>,
    @location(11) spill_b: vec4<f32>,
    @location(12) spill_aux: vec4<f32>,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local: vec2<f32>,
    @location(1) world: vec2<f32>,
    @location(2) @interpolate(flat) half_size: vec2<f32>,
    @location(3) @interpolate(flat) radii: vec4<f32>,
    @location(4) @interpolate(flat) exps: vec4<f32>,
    @location(5) @interpolate(flat) color: vec4<f32>,
    @location(6) @interpolate(flat) params: vec4<f32>,
    @location(7) @interpolate(flat) rot_misc: vec4<f32>,
    @location(8) @interpolate(flat) clip_bounds: vec4<f32>,
    @location(9) @interpolate(flat) clip_radii: vec4<f32>,
    @location(10) @interpolate(flat) clip_exps: vec4<f32>,
    @location(11) @interpolate(flat) clip_rot: vec4<f32>,
    @location(12) @interpolate(flat) spill_a: vec4<f32>,
    @location(13) @interpolate(flat) spill_b: vec4<f32>,
    @location(14) @interpolate(flat) spill_aux: vec4<f32>,
};

// A padded unit quad (two triangles) expanded per instance.
fn quad_corner(vi: u32) -> vec2<f32> {
    let right = vi == 1u || vi == 2u || vi == 4u;
    let bottom = vi == 2u || vi == 4u || vi == 5u;
    return select(vec2<f32>(-1.0), vec2<f32>(1.0), vec2<bool>(right, bottom));
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, inst: Inst) -> VsOut {
    let center = inst.bounds.xy;
    let half_size = inst.bounds.zw;
    // Deferred marks must share the exact sample grid of the backdrop.
    let padding = abs(inst.rot_misc.w);

    // Local coordinate, expanded so AA feather / stroke outset / shadow blur fit.
    let local = quad_corner(vi) * (half_size + vec2<f32>(padding, padding));

    // Rotate local -> world about the shape center.
    let c = inst.rot_misc.x;
    let s = inst.rot_misc.y;
    let rotated = vec2<f32>(c * local.x - s * local.y, s * local.x + c * local.y);
    let world = center + rotated;

    // Logical pixels -> clip space (screen y is downward). Nudge by half a
    // physical pixel so geometry samples at pixel centers (crisp axis-aligned
    // edges); `u.scale` converts that half physical pixel into logical units.
    let half_px = select(0.5 / max(u.scale, 1e-6), 0.0, inst.rot_misc.w < 0.0);
    let wp = world + vec2<f32>(half_px, half_px);
    let ndc = vec2<f32>(
        (wp.x - u.region.x) / u.region.z * 2.0 - 1.0,
        1.0 - (wp.y - u.region.y) / u.region.w * 2.0,
    );

    return VsOut(
        vec4<f32>(ndc, 0.0, 1.0),
        local,
        world,
        half_size,
        inst.radii,
        inst.exps,
        inst.color,
        inst.params,
        inst.rot_misc,
        inst.clip_bounds,
        inst.clip_radii,
        inst.clip_exps,
        inst.clip_rot,
        inst.spill_a,
        inst.spill_b,
        inst.spill_aux,
    );
}

// BEGIN CLIP MODULE
// Polyline vertices for `KIND_PATH` instances, in logical pixels relative to
// the instance's center. Oversized contours use pairs of
// points here too, with closed indicating a visible boundary interval.
struct PathPoint {
    pos: vec2<f32>,
    contour_end: u32,
    closed: u32,
};
// The frame's path points, one vec4 each, then its clip records, four each.
// Together they keep every pipeline within the four storage buffers per stage
// that downlevel devices allow. All values are plain floats, exact as indices.
@group(PAINT_GROUP) @binding(2) var<storage, read> geometry: array<vec4f>;

fn path_point(i: u32) -> PathPoint {
    let v = geometry[i];
    return PathPoint(v.xy, u32(v.z), u32(v.w));
}

// Whether a corner exponent is the circular n = 2 — `CornerExponents::CIRCULAR`,
// the default, and so the case worth not paying `pow` for. Both the p-norm and
// its gradient branch on this; sharing the test keeps them from disagreeing
// about which one they are computing.
fn is_circular(n: f32) -> bool {
    return n <= 2.0001 && n >= 1.9999;
}

// p-norm of a non-negative vector. n = 2 is Euclidean length (circular corner);
// larger n flattens toward a squircle.
fn shape_pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (is_circular(n)) {
        return length(v);
    }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

// Signed distance to a superellipse rounded box with per-corner radius/exponent,
// paired with its analytic outward unit gradient. `p` is in the
// shape's local frame; `.x` is distance (negative inside), `.yz` is the normal.
//
// The field is a true distance only for n = 2; for other exponents |∇field| != 1,
// so callers divide the field by |∇| to recover a first-order distance estimate.
// Using the *analytic* gradient (rather than screen-space derivatives) keeps that
// estimate exact and smooth — no finite-difference spikes at concave cusps (which
// otherwise spawn phantom stroke bands) and no noise at the arc→edge junction.
// Keep the corner choice, radius clamp and zero of this field in sync with
// clip_field in mosaic_render/clip.blood (ClipShape.contains for hit-testing).
fn field_grad(p: vec2f, half_size: vec2f, radii: vec4f, exps: vec4f) -> vec3f {
    var r: f32;
    var n: f32;
    if (p.x >= 0.0) {
        if (p.y >= 0.0) { r = radii.z; n = exps.z; } // br
        else { r = radii.y; n = exps.y; }            // tr
    } else {
        if (p.y >= 0.0) { r = radii.w; n = exps.w; } // bl
        else { r = radii.x; n = exps.x; }            // tl
    }
    r = min(r, min(half_size.x, half_size.y));

    let q = abs(p) - half_size + vec2<f32>(r, r);
    let m = max(q, vec2<f32>(0.0, 0.0));

    var field: f32;
    var grad: vec2<f32>;
    if (m.x > 0.0 && m.y > 0.0) {
        // Corner: distance to the superellipse isoline, with its analytic gradient
        // ∇(‖m‖_n) = ‖m‖_n^{1-n} · (m.x^{n-1}, m.y^{n-1}).
        //
        if (is_circular(n)) {
            // The circle is the isoline whose gradient is already a unit radial
            // vector, so the general form's three `pow` calls collapse to a
            // normalize. This is the default corner, so it is the path most
            // corner fragments in a frame actually take.
            let p_norm = length(m);
            field = p_norm - r;
            grad = m / max(p_norm, 1e-6);
        } else {
            // For n < 1 that gradient diverges as a coordinate → 0 (the
            // superellipse cusp), which would collapse the normalized distance
            // to zero along the internal region seams and leak faint bands into
            // fills/strokes. A sub-pixel floor on each coordinate tames the
            // singularity; for n >= 1 the floored term is ~0 anyway, so it
            // changes nothing.
            let e = select(0.0, 0.5, n < 1.0);
            let p_norm = shape_pnorm(m, n);
            let inv = pow(max(p_norm, 1e-6), 1.0 - n);
            field = p_norm - r;
            grad = vec2<f32>(inv * pow(max(m.x, e), n - 1.0), inv * pow(max(m.y, e), n - 1.0));
        }
    } else {
        // Straight edge or interior: the nearest boundary point lies along one
        // axis, so the gradient is an axis-aligned unit vector.
        field = (m.x + m.y) - r + min(max(q.x, q.y), 0.0);
        if (m.x > 0.0) {
            grad = vec2<f32>(1.0, 0.0);          // on a left/right edge
        } else if (m.y > 0.0) {
            grad = vec2<f32>(0.0, 1.0);          // on a top/bottom edge
        } else if (q.x > q.y) {
            grad = vec2<f32>(1.0, 0.0);          // interior, nearest edge vertical
        } else {
            grad = vec2<f32>(0.0, 1.0);          // interior, nearest edge horizontal
        }
    }

    let direction = select(vec2f(-1), vec2f(1), p >= vec2f(0));
    return vec3f(field, grad * direction) / max(length(grad), 1e-6);
}

fn sd_shape(p: vec2f, half_size: vec2f, radii: vec4f, exps: vec4f) -> vec2f {
    return vec2f(field_grad(p, half_size, radii, exps).x, 1.0);
}

fn signed_distance(shape: vec2<f32>) -> f32 {
    // Field / |gradient| — a first-order distance estimate in logical pixels.
    return shape.x / max(shape.y, 1e-6);
}

// Shared by clipped draws, opaque faces and refracting faces. Geometry data
// is independent of every light and of the source image behind the material.
struct Material {
    tile: vec4f,
    mapping: vec4f,
    local: vec4f,
    profile: vec4f,
    response: vec4f,
    optics: vec4f,
    liquid: vec4f,
    plane: vec4f,
    lights: array<vec4f, 16>,
};
@group(PAINT_GROUP) @binding(4) var contour_map: texture_2d<f32>;
@group(PAINT_GROUP) @binding(5) var<storage, read> materials: array<Material>;

fn contour_texel(p: vec2i) -> vec3f {
    let v = round(textureLoad(contour_map, p, 0) * 255.0);
    return vec3f((dot(v.rg, vec2f(1, 256)) - 32768.0) * 0.125, v.ba / 127.5 - 1.0);
}

// Exact fallback when a tile at the requested accuracy cannot fit. Every
// interval contributes to winding. Only exposed boundaries affect distance.
fn contour_segments(span: vec4f, p: vec2f) -> vec3f {
    var best = 1e30;
    var grad = vec2f(0, 1);
    var winding = 0i;
    for (var i = u32(span.x); i < u32(span.y); i += 2u) {
        let edge = path_point(i);
        let a = edge.pos;
        let b = path_point(i+1u).pos;
        let v = b - a;
        if ((a.y > p.y) != (b.y > p.y) && p.x < a.x + (p.y - a.y)*v.x/v.y) {
            winding += select(-1i, 1i, v.y > 0.0);
        }
        if (edge.closed == 0u) { continue; }
        let delta = p - a - v * clamp(dot(p-a, v) / dot(v, v), 0.0, 1.0);
        let d = length(delta);
        if (d < best) {
            best = d;
            let n = normalize(vec2f(v.y, -v.x));
            grad = select(select(n, -n, edge.closed == 2u), delta / max(d, 1e-8), d > 0.0);
        }
    }
    let inside = select(winding != 0, (winding & 1) != 0, span.w > 0.5);
    return vec3f(select(best, -best, inside), select(grad, -grad, inside && best > 0.0));
}

fn contour_field(id: u32, p: vec2f) -> vec3f {
    let rect = materials[id].tile;
    let m = materials[id].mapping;
    if (rect.z == 0.0) {
        let field = contour_segments(rect, p / m.w);
        return vec3f(field.x * m.w, field.yz);
    }
    let texel = m.xy + p * m.z - 0.5;
    let q = clamp(texel, rect.xy, rect.xy + rect.zw - 1.0);
    let at = vec2i(min(floor(q), rect.xy + rect.zw - 2.0));
    let f = q - vec2f(at);
    // Filter decoded signed distances, including across carries in the low byte.
    let top = mix(contour_texel(at), contour_texel(at + vec2i(1, 0)), f.x);
    let bottom = mix(contour_texel(at + vec2i(0, 1)), contour_texel(at + vec2i(1)), f.x);
    let v = mix(top, bottom, f.y);
    let n = select(vec2f(0, 1), v.yz / max(length(v.yz), 1e-5), length(v.yz) > 0.01);
    // Inverted clips and displaced rays can be arbitrarily far outside the tile.
    return vec3f((v.x + length(texel - q)) / m.z, n);
}

// Closest point on an ellipse by the monotone Lagrange multiplier equation.
// Sort axes to handle the two equal minima on the interior major axis.
fn ellipse_field(p: vec2f, radius: vec2f) -> vec3f {
    let swap = radius.y > radius.x;
    let r = select(radius, radius.yx, swap);
    let a = abs(select(p, p.yx, swap));
    let diff = r.x * r.x - r.y * r.y;
    var foot = vec2f(r.x, 0);
    if (a.y > 1e-6) {
        var lo = r.y * a.y;
        var hi = length(r * a);
        for (var i = 0; i < 18; i++) {
            let t = (lo + hi) * 0.5;
            let unit = r * a / vec2f(t + diff, t);
            if (dot(unit, unit) > 1.0) { lo = t; } else { hi = t; }
        }
        foot = r * normalize(r * a / vec2f(hi + diff, hi));
    } else if (diff > r.x * a.x) {
        let c = r.x * a.x / diff;
        foot = r * vec2f(c, sqrt(max(1.0 - c*c, 0.0)));
    }
    let g = normalize(foot / (r * r));
    let n = select(g, g.yx, swap) * select(vec2f(-1), vec2f(1), p >= vec2f(0));
    return vec3f(dot(a - foot, g), n);
}

fn material_field(id: u32, p: vec2f, half_size: vec2f, radii: vec4f, exps: vec4f) -> vec3f {
    let kind = materials[id].local.z;
    if (kind == 3.0) { return contour_field(id, p); }
    if (kind == 1.0) { return ellipse_field(p, half_size); }
    return field_grad(p, half_size, radii, exps);
}

// (height, derivative) in rim-to-plateau coordinates. Program glass replaces
// its slope dynamically. Its portable edge fallback is Convex.
fn height_slope(x: f32, code: f32) -> vec2f {
    let v = 1.0 - x;
    switch u32(code) {
        case 0u: { return vec2f(0); }
        case 2u: { return vec2f(x*x, 2.0*x); }
        case 3u: { return vec2f(sin(3.14159265*x), 3.14159265*cos(3.14159265*x)); }
        case 4u, 5u: {
            let w = min(v, 0.999);
            let root = 1.0 - w*w*w*w;
            let h = sqrt(sqrt(max(1.0 - v*v*v*v, 0.0)));
            let slope = w*w*w / max(sqrt(root) * sqrt(sqrt(root)), 0.001);
            return select(vec2f(h, slope), vec2f(1.0 - h, -slope), code == 5.0);
        }
        case 6u: {
            let t = max(1.0 - x*(44.0/12.0), 0.0);
            return vec2f(1.0 - x*x*(3.0 - 2.0*x) - (6.0/34.0)*t*t*t,
                         -6.0*x*v + (66.0/34.0)*t*t);
        }
        case 7u: { return vec2f(1.0 - v*v*v*v, 4.0*v*v*v); }
        case 9u: { return vec2f(v*v - 1.0, -2.0*v); }
        default: { return vec2f(1.0 - v*v, 2.0*v); }
    }
}

fn schlick(f0: f32, cosine: f32) -> f32 {
    let v = 1.0 - clamp(cosine, 0.0, 1.0);
    return f0 + (1.0 - f0) * v*v*v*v*v;
}

fn radial_falloff(dist: f32, radius: f32) -> f32 {
    if (radius <= 0.0) { return 0.0; }
    let x = clamp(1.0 - dist * dist / (radius * radius), 0.0, 1.0);
    return x * x;
}

// Direction and attenuation. Zero direct reach is unlimited. Spill uses
// independent radius, where zero explicitly extinguishes point and spot.
fn incident(a: vec4f, b: vec4f, world: vec2f, spill: bool) -> vec4f {
    if (a.w == 1.0) { return vec4f(b.xyz, 1); }
    let delta = vec3f(a.xy - world, a.z);
    let l = delta * inverseSqrt(max(dot(delta, delta), 1e-6));
    var weight = 1.0;
    if (spill || b.w > 0.0) { weight = radial_falloff(length(delta.xy), b.w); }
    if (a.w == 2.0) {
        let axis = vec3f(b.xy - a.xy, -a.z);
        let cosine = -dot(l, axis) * inverseSqrt(max(dot(axis, axis), 1e-6));
        let t = clamp((cosine - b.z) / max(0.25 * (1.0 - b.z), 1e-6), 0.0, 1.0);
        weight *= t*t*(3.0 - 2.0*t);
    }
    return vec4f(l, weight);
}

// Plane lives in the contour view box (rect-local coordinates for analytic
// geometry). Inset and AA remain logical distances, independent of the fit.
fn liquid_distances(id: u32, p: vec2f, half_size: vec2f, radii: vec4f, exps: vec4f, aa: f32) -> vec2f {
    let surface = materials[id].local;
    let plane = materials[id].plane;
    let fit = materials[id].mapping.w;
    let position = surface.xy + p / fit;
    var wall = 0.0;
    if (surface.w > 0.0) {
        let inner = u32(surface.w);
        // An analytic shell fits the inner contour to its rect. Two paths
        // share authored coordinates, including nonzero view-box origins.
        let inner_fit = materials[inner].mapping.w;
        let shared_view = surface.z == 3.0;
        let q = select(p, (position - materials[inner].local.xy) * inner_fit, shared_view);
        wall = contour_field(inner, q).x * select(1.0, fit / inner_fit, shared_view);
    } else {
        wall = material_field(id, p, half_size, radii, exps).x + materials[id].liquid.w;
    }
    let offset = (plane.z - dot(surface.xy, plane.xy)) * fit;
    return vec2f(wall, liquid_level(p, half_size, plane.xy, offset, aa));
}

// Outside the projected bounds a finite plane means completely full or
// empty. Neither the capillary rise nor the AA footprint can bring it back.
fn liquid_level(p: vec2f, extent: vec2f, n: vec2f, offset: f32, aa: f32) -> f32 {
    if (abs(offset) > dot(extent, abs(n))) {
        return sign(offset) * (max(extent.x, extent.y) + 2.0 * aa);
    }
    return (offset - dot(p, n)) / max(length(n), 1e-6);
}

// The backdrop is behind the entire relief. Project the cavity at the
// shell fraction of that distance, then sample height midway along the ray.
fn liquid_ray(bend: vec2f, thickness: f32, relief: vec4f) -> vec2f {
    return bend * clamp(thickness / max(relief.z, 1e-6), 0.0, 1.0);
}

// The wall and both projected edges of the free surface refract independently.
// Keep derivatives outside divergent coverage and light branches.
struct LiquidSection {
    edge: vec3f,
    chord: f32,
    contact: f32,
    radius: f32,
};
fn liquid_section(dist: vec2f, radius: f32) -> LiquidSection {
    let v = clamp(1.0 + dist.x / radius, 0.0, 1.0);
    let chord = sqrt(1.0 - v * v);
    let contact = v * v * v * v;
    let level = dist.y - 0.15 * radius * contact;
    let span = 0.075 * radius * chord;
    return LiquidSection(vec3f(dist.x, level - span, level + span), chord, contact, radius);
}

struct Liquid {
    transmission: vec3f,
    focus: vec3f,
    scatter: vec3f,
    top: vec3f,
    band: f32,
};
fn liquid_volume(section: LiquidSection, width: vec3f, up: vec2f, outward: vec2f,
                 logT: vec3f, path: f32, height: f32, aspect: f32, index: f32) -> Liquid {
    let edge = section.edge;
    let cover = smoothstep(-width, width, -edge);
    let wet = cover.x * cover.y;
    if (wet <= 0.0 || path <= 0.0) {
        return Liquid(vec3f(1.0), vec3f(1.0), vec3f(0.0), vec3f(0.0), 0.0);
    }
    let band = max(cover.y - cover.z, 0.0);
    let lip = cover.z * smoothstep(-0.055 * section.radius - width.z, width.z, edge.z);
    // The projected chord is also the cosine at a circular inner wall.
    // Rays beyond the critical angle travel farther before escaping.
    let chord = section.chord;
    let critical = sqrt(1.0 - 1.0 / max(index * index, 1.0));
    let trapped = 1.0 - smoothstep(0.0, max(critical, 1e-4), chord);
    // The projected area scales with chord squared. Taper optical thickness
    // by the same aspect at the shoulder as we gain in the belly. The
    // geometric mean of shell and relief shares the Snell secant in path.
    let belly = chord * chord;
    let depth = path * height * mix(1.0 / aspect, aspect, belly * belly);
    let travel = depth * (1.0 + 2.3 * trapped * trapped + 0.55 * lip - 0.42 * band);
    let t = exp(logT * travel);
    // Single scattering and internal focus escape from the midpoint of the
    // path. Only extinguished light can scatter, so clear media stay clear.
    let escape = sqrt(t);
    let scatter = wet * escape * (1.0 - t) * (1.0 - trapped);
    let across = outward - up * dot(outward, up);
    let tilt = edge.z / max(edge.z - edge.y, width.z);
    let top = normalize(vec3f(up - 0.95 * section.contact * across, 0.45 + 1.65 * clamp(tilt, 0.0, 1.0)));
    return Liquid(mix(vec3f(1.0), t, wet), mix(vec3f(1.0), escape, wet), scatter, top, band * cover.x);
}

fn liquid_light(fluid: Liquid, normal: vec3f, light: vec3f) -> vec3f {
    // At grazing incidence favor the forward lobe on the far shoulder.
    let forward = max(-dot(normal.xy, light.xy), 0.0);
    var radiance = fluid.scatter * (0.06 + 0.88 * forward * forward);
    if (fluid.band > 0.0) {
        let half_ray = light + vec3f(0.0, 0.0, 1.0);
        let half_dir = half_ray * inverseSqrt(max(dot(half_ray, half_ray), 1e-6));
        let gloss = pow(max(dot(fluid.top, half_dir), 0.0), 48.0);
        let diffuse = max(dot(fluid.top, light), 0.0);
        radiance += fluid.band * (0.24 * diffuse * fluid.focus + vec3f(0.55 * gloss));
    }
    return radiance;
}

// Keep LiquidSection and Liquid as values. For local struct vars Naga emits
// Offset decorations that Vulkan forbids in Function storage (VUID 10684).
fn liquid_mask_section(wet: bool, id: u32, p: vec2f, half_size: vec2f,
                       radii: vec4f, exps: vec4f, aa: f32) -> LiquidSection {
    if (!wet) { return LiquidSection(); }
    let bevel = materials[id].profile.y;
    let radius = min(half_size.x, half_size.y);
    return liquid_section(liquid_distances(id, p, half_size, radii, exps, aa),
        max(select(radius, min(radius, bevel), bevel > 0.0), aa));
}

fn liquid_mask(id: u32, p: vec2f, bend: vec2f, half_size: vec2f, radii: vec4f, exps: vec4f, aa: f32,
               rot: vec2f, outward: vec2f, x: f32, path: f32, thickness: f32, index: f32) -> Liquid {
    let wet = id > 0u && materials[id].liquid.w >= 0.0;
    var offset = vec2f(0.0);
    if (wet) {
        offset = liquid_ray(bend, thickness, materials[id].profile);
    }
    let section = liquid_mask_section(wet, id, p + offset, half_size, radii, exps, aa);
    let width = max(vec3f(0.75 * aa), fwidthCoarse(section.edge));
    if (wet) {
        let profile = materials[id].profile;
        let n = normalize(materials[id].plane.xy);
        let up = -vec2f(rot.x*n.x - rot.y*n.y, rot.y*n.x + rot.x*n.y);
        var height = 1.0;
        var aspect = 1.0;
        if ((profile.x == 1.0 || profile.x == 4.0 || profile.x == 7.0) && profile.y > 0.0 && profile.z > 0.0) {
            height = height_slope(min(x + 0.5 * length(offset) / profile.y, 1.0), profile.x).x;
            aspect = sqrt(max(profile.z / max(thickness, 1e-6), 1.0));
        }
        return liquid_volume(section, width, up, outward, materials[id].liquid.rgb, path, height, aspect, index);
    }
    return Liquid();
}

struct ClipGpu {
    bounds: vec4<f32>,
    radii: vec4<f32>,
    exps: vec4<f32>,
    rot: vec4<f32>,
};

fn clip_node(index: u32) -> ClipGpu {
    let i = u.clip_start + index * 4u;
    return ClipGpu(geometry[i], geometry[i + 1u], geometry[i + 2u], geometry[i + 3u]);
}

fn clip_sample(world: vec2<f32>, bounds: vec4<f32>, radii: vec4<f32>, exps: vec4<f32>,
               rot: vec2<f32>, inverted: bool) -> f32 {
    let rel = world - bounds.xy;
    let local = vec2<f32>(dot(rot, rel), dot(vec2<f32>(-rot.y, rot.x), rel));
    var d = 0.0;
    if (exps.x < 0.0) { d = contour_field(u32(radii.x), local).x; }
    else { d = field_grad(local, bounds.zw, radii, exps).x; }
    return clamp(0.5 - select(d, -d, inverted) * u.scale, 0.0, 1.0);
}

fn clip_coverage(world: vec2<f32>, bounds: vec4<f32>, radii: vec4<f32>, exps: vec4<f32>,
                 rot: vec4<f32>, head: i32) -> f32 {
    // The inline z includes has_clip. Ancestors only store the inversion bit.
    var coverage = clip_sample(world, bounds, radii, exps, rot.xy, rot.z > 1.5);
    var index = head;
    while (index >= 0 && coverage > 0.0) {
        let node = clip_node(u32(index));
        coverage *= clip_sample(world, node.bounds, node.radii, node.exps, node.rot.xy, node.rot.z > 0.5);
        index = i32(node.rot.w);
    }
    return coverage;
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

// END CLIP MODULE

// Signed distance to the ellipse inscribed in the instance, paired with
// |∇field| the way `sd_shape` is.
//
// The exact ellipse distance needs a quartic root find; this instead measures
// the point in the space where the ellipse is the unit circle and lets the
// caller's `field ÷ |∇|` recover the distance to first order — the same trade
// the superellipse corners already make, and exact for a circle, where the
// scaling is uniform.
//
// `a` is (rx, ry, arc start, arc sweep). A sweep of a whole turn is the closed
// ellipse and keeps the field signed; anything less is an arc, which encloses
// nothing and so reports an unsigned distance. Outside an arc's angular span
// the nearest point on it is one of its two ends, and the two agree on the
// boundary ray, so the field stays continuous across it.
fn sd_ellipse(p: vec2<f32>, a: vec4<f32>) -> vec2<f32> {
    let r = max(a.xy, vec2<f32>(1e-6, 1e-6));
    let q = p / r;
    let l = length(q);
    let field = l - 1.0;
    // ∇(|p/r| - 1) = (p/r²)/|p/r|.
    let grad = (q / max(l, 1e-6)) / r;
    let grad_len = max(length(grad), 1e-6);

    if (a.w >= TAU - 1e-4) {
        return vec2<f32>(field, grad_len);
    }

    // The angle is taken in `q`'s space, where the ellipse is the unit circle,
    // because that is the space the arc is parameterized in: a point on the
    // outline at parameter θ is (rx·cos θ, ry·sin θ), whose *polar* angle is
    // not θ unless the two radii agree. Measuring the polar angle instead
    // would put the span's ends somewhere other than the arc's own endpoints,
    // and the cap planes — which are built from those endpoints — would cut in
    // the wrong place on every ellipse that is not a circle.
    //
    // Angles grow clockwise because screen y runs down, which is what makes
    // this agree with the authored `0deg` = left→right convention.
    var rel = atan2(q.y, q.x) - a.z;
    rel = rel - TAU * floor(rel / TAU);
    if (rel <= a.w) {
        return vec2<f32>(abs(field), grad_len);
    }
    let e0 = vec2<f32>(r.x * cos(a.z), r.y * sin(a.z));
    let e1 = vec2<f32>(r.x * cos(a.z + a.w), r.y * sin(a.z + a.w));
    return vec2<f32>(min(distance(p, e0), distance(p, e1)), 1.0);
}

// Accumulate directed crossings over the whole path. Never join or cap
// across a moveto. Fill implicitly closes open contours, stroke honours Z.
fn sd_path(p: vec2<f32>, a: vec4<f32>, b: vec4<f32>, mode: f32, stroke: vec2<f32>) -> vec2<f32> {
    let end = u32(a.x) + u32(a.y);
    let stroking = mode == 1.0;
    var nearest = 1e30;
    var winding = 0i;
    var base = u32(a.x);
    while (base < end) {
        let start = path_point(base);
        if (start.contour_end <= base + 1u || start.contour_end > end) { break; }
        let n = start.contour_end - base;
        let closed = start.closed != 0u || mode == 0.0;
        let segments = select(n - 1u, n, closed);
        var d = 1e30;
        var turns = 0i;
        for (var i = 0u; i < segments; i++) {
            let pa = path_point(base + i).pos;
            let pb = path_point(base + (i + 1u) % n).pos;
            let e = pb - pa;
            let w = p - pa;
            let t = clamp(dot(w, e) / max(dot(e, e), 1e-12), 0.0, 1.0);
            d = min(d, length(w - e * t));
            if (closed) {
                // Use a half-open y interval so a vertex counts just once.
                let side = e.x * w.y - e.y * w.x;
                if (pa.y <= p.y && pb.y > p.y && side > 0.0) { turns++; }
                if (pb.y <= p.y && pa.y > p.y && side < 0.0) { turns--; }
            }
        }
        if (b.y > 0.5) {
            // A vertex is the nearest feature exactly where the point lies past
            // the end of the incoming edge and before the start of the outgoing
            // one — a wedge that only exists on the outside of the turn, which is
            // where a join has to be drawn. There the field currently reports the
            // distance to the vertex, and that circle is the round join.
            //
            // Mitering replaces it with the distance to the further of the two
            // *extended* edges: `max` of two half-planes, whose level set is their
            // intersection — the sharp corner where the two offsets meet. It is
            // never larger than the distance to the vertex, so folding it in with
            // `min` cannot disturb a fragment some other segment was already
            // closer to.
            let first = select(1u, 0u, closed);
            let last = select(n - 1u, n, closed);
            for (var k = first; k < last; k = k + 1u) {
                let v = path_point(base + k).pos;
                let pv = p - v;
                let into = normalize(v - path_point(base + (k + n - 1u) % n).pos);
                let out = normalize(path_point(base + (k + 1u) % n).pos - v);
                if (dot(pv, into) > 0.0 && dot(pv, out) < 0.0) {
                    // Half the angle between the edges, as its cosine: the miter
                    // reaches 1/cos of a half-width, so this is also the limit
                    // test — and it needs no stroke width, because the ratio does
                    // not depend on one.
                    let cos_half = sqrt(max(0.5 + 0.5 * dot(into, out), 0.0));
                    if (cos_half * b.z > 1.0) {
                        let across = abs(dot(pv, vec2<f32>(-into.y, into.x)));
                        let along = abs(dot(pv, vec2<f32>(-out.y, out.x)));
                        d = min(d, max(across, along));
                    }
                }
            }
        }
        winding += turns;
        if (stroking) {
            // Union the individual stroke bands, including each open contour's caps.
            let half_width = stroke.y * 0.5;
            d = abs(select(d, -d, turns != 0i) - stroke.x) - half_width;
            if (!closed && abs(b.x - CAP_ROUND) > 0.5) {
                let tail = path_point(base + n - 1u).pos;
                let head_dir = path_point(base + 1u).pos - start.pos;
                let tail_dir = tail - path_point(base + n - 2u).pos;
                let extend = select(0.0, half_width, b.x == CAP_SQUARE);
                let before = -dot(p - start.pos, head_dir) / max(length(head_dir), 1e-6);
                let after = dot(p - tail, tail_dir) / max(length(tail_dir), 1e-6);
                d = max(d, max(before, after) - extend);
            }
        }
        nearest = min(nearest, d);
        base = start.contour_end;
    }
    let inside = select(winding != 0i, (winding & 1i) != 0i, a.w > 0.5);
    return vec2<f32>(select(nearest, -nearest, inside && !stroking), 1.0);
}

fn opaque_face(id: u32, input: VsOut, d: f32, outward: vec2f, albedo: vec4f, aa: f32, fluid: Liquid) -> vec4f {
    let profile = materials[id].profile;
    let gain = materials[id].response;
    let bevel = profile.y;
    let radius = max(-d, 0.0);
    let x = clamp(radius / max(bevel, 1e-6), 0.0, 1.0);
    let h = height_slope(x, profile.x);
    let z = select(0.0, profile.z * (h.x - height_slope(0.0, profile.x).x), bevel > 0.0);
    let slope = select(0.0, clamp(h.y * profile.z / max(bevel, 1e-6), -256.0, 256.0), radius < bevel);
    let normal = normalize(vec3f(outward * slope, 1));
    let cavity = max(-z, 0.0);
    let shadow = materials[id].optics.w;
    let ao = 1.0 - shadow * cavity / (radius + cavity + 1e-6);
    let fresnel = mix(1.0, schlick(0.04, normal.z), gain.w);
    let exponent = exp2(3.0 + 7.0 * profile.w);
    var base = albedo.rgb;
    if (materials[id].liquid.w >= 0.0) { base *= fluid.transmission; }
    var color = base * (gain.x * ao);
    for (var i = 0u; i < u32(materials[id].plane.w); i++) {
        let k = 4u * i;
        let l = incident(materials[id].lights[k], materials[id].lights[k+1u], input.world, false);
        let energy = materials[id].lights[k+2u].rgb;
        let spread = materials[id].lights[k+3u].x;
        let edge = dot(outward, l.xy);
        var visible = 1.0;
        if (cavity > 0.0 && edge > 0.0) {
            // Local lip occlusion, softened by one pixel and the emitter disc.
            let width = aa + radius * spread;
            visible = mix(1.0, smoothstep(-width, width, radius*l.z - cavity*edge), shadow);
        }
        let cosine = dot(normal, l.xyz);
        let spec = pow(max(spread_lobe(cosine, spread), 1e-4), exponent);
        var gloss = vec3f(spec * gain.z * fresnel);
        if (materials[id].liquid.w >= 0.0) { gloss += liquid_light(fluid, normal, l.xyz); }
        color += energy * (l.w * visible) * (base * gain.y * max(cosine, 0.0) + albedo.a * gloss);
    }
    return vec4f(color, albedo.a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let packed = u32(in.clip_rot.w);
    let kind = f32(packed & 3u);
    let head_index = i32(packed >> 2u) - 1;
    var field = vec3f(0);
    if (kind == 3.0) {
        field = contour_field(u32(in.radii.x), in.local);
    } else if (kind == KIND_BOX) {
        field = field_grad(in.local, in.half_size, in.radii, in.exps);
    } else if (kind == KIND_ELLIPSE && in.radii.w >= TAU - 1e-4) {
        field = ellipse_field(in.local, in.half_size);
    } else if (kind == KIND_ELLIPSE) {
        field.x = signed_distance(sd_ellipse(in.local, in.radii));
    } else {
        field.x = signed_distance(sd_path(in.local, in.radii, in.exps, in.rot_misc.z, in.params.xy));
    }
    let d = field.x;
    let rot = in.rot_misc.xy;
    let outward = vec2f(rot.x*field.y - rot.y*field.z, rot.y*field.y + rot.x*field.z);
    let aa = 1.0 / max(u.scale, 1e-4);
    let mode = in.rot_misc.z;
    let face = u32(select(0.0, in.params.x, mode == 0.0));
    var liquid_x = 0.0;
    var path = 1.0;
    if (face > 0u && materials[face].liquid.w >= 0.0) {
        liquid_x = clamp(-d / max(materials[face].profile.y, 1e-6), 0.0, 1.0);
        path = max(materials[face].profile.z, 1.0);
    }
    let liquid = liquid_mask(face, in.local, vec2f(0.0), in.half_size, in.radii, in.exps, aa,
        rot, outward, liquid_x, path, path, 1.5);

    var scatter = 1.0;
    var cov: f32;
    if (mode < 0.5) {
        // Fill.
        cov = clamp(0.5 - d / aa, 0.0, 1.0);
        if (kind == 3.0) {
            let width = select(0.75 * aa, aa, in.rot_misc.w < 0.0);
            cov = smoothstep(-width, width, -d);
        }
    } else if (mode < 1.5) {
        // Stroke: a band of uniform width around the `offset` isoline (logical px).
        let band = select(abs(d - in.params.x) - in.params.y * 0.5, d, kind == KIND_PATH);
        cov = clamp(0.5 - band / aa, 0.0, 1.0);

        // Path caps were evaluated per contour. An open arc has just two.
        if (kind == KIND_ELLIPSE && in.radii.w < TAU - 1e-4 && abs(in.exps.x - CAP_ROUND) > 0.5) {
            let r = max(in.radii.xy, vec2<f32>(1e-6));
            let a0 = in.radii.z;
            let a1 = in.radii.z + in.radii.w;
            let head = vec2<f32>(r.x * cos(a0), r.y * sin(a0));
            let tail = vec2<f32>(r.x * cos(a1), r.y * sin(a1));
            let head_dir = normalize(vec2<f32>(-r.x * sin(a0), r.y * cos(a0)));
            let tail_dir = normalize(vec2<f32>(-r.x * sin(a1), r.y * cos(a1)));
            let extend = select(0.0, in.params.y * 0.5, in.exps.x > 1.5);
            let before = -dot(in.local - head, head_dir) - extend;
            let after = dot(in.local - tail, tail_dir) - extend;
            cov *= clamp(0.5 - before / aa, 0.0, 1.0) * clamp(0.5 - after / aa, 0.0, 1.0);
        }

        // The mask is flat per instance, so the common full-outline path
        // skips classification for the entire quad. NONE is defensive: CPU
        // flattening normally omits those strokes before they reach the GPU.
        // Only a box has four sides to name; every other outline is flattened
        // with the whole-outline mask.
        let edge_mask = u32(in.params.z + 0.5);
        if (edge_mask == 0u) {
            cov = 0.0;
        } else if (edge_mask != 15u) {
            // Attribute each partial-outline fragment to one box edge.
            // Straight segments select themselves; rounded corners split at
            // their diagonal so adjacent half-arcs do not end bluntly.
            let edge_distance = abs(in.local) - in.half_size;
            var edge = 0u;
            if (edge_distance.x > edge_distance.y) {
                edge = select(1u, 2u, in.local.x >= 0.0); // left / right
            } else {
                edge = select(4u, 8u, in.local.y >= 0.0); // top / bottom
            }
            if ((edge_mask & edge) == 0u) {
                cov = 0.0;
            }
        }
    } else if (mode < 2.5) {
        // Shadow: soft falloff from the (spread-expanded) silhouette.
        //
        // A box spreads by growing its rect and radii before it gets here, so
        // its `params.y` is zero. Nothing else has a rect to grow, so its
        // spread dilates the field instead — the same operation, one level
        // down.
        let blur = max(in.params.x, 1e-3);
        cov = 1.0 - smoothstep(0.0, blur, d - in.params.y);
    } else {
        // Spill: outside only, with an optional full-strength shoulder before
        // the authored fraction of the reach fades to exact zero.
        let reach = max(in.params.x, 0.0);
        let fade = clamp(in.params.y, 0.0, 1.0);
        let core = reach * (1.0 - fade);
        // Deferred glass composites its covered fraction over this spill.
        let limit = select(0.0, -aa, in.rot_misc.w < 0.0 && kind == 3.0);
        var outward = select(1.0, 0.0, d < limit || d > reach);
        if (fade * reach > 1e-6 && d > core) {
            let radius = max(reach - core, 1e-6);
            let x = clamp(1.0 - ((d - core) * (d - core)) / (radius * radius), 0.0, 1.0);
            outward *= x * x;
        }
        cov = outward;
        if (mode > 3.0 && d >= limit && d <= reach && reach > 0.0) {
            scatter = outward;
            cov = 1.0;
        }
    }

    if (in.clip_rot.z > 0.5) {
        cov *= clip_coverage(in.world, in.clip_bounds, in.clip_radii, in.clip_exps, in.clip_rot, head_index);
    }

    // Resolve the paint: a flat color rides on the instance, anything richer
    // (gradients, a stack of layers) is composited from the paint buffers.
    // Coverage is applied once, to the finished color — applying it per layer
    // would darken every anti-aliased edge.
    //
    // Spill re-samples at its emitting edge below and discards whatever this
    // produced, so it is skipped here — and spill quads, padded out to the
    // light's whole reach, are exactly where fragment counts peak.
    if (cov <= 0.0) { return vec4f(0); }
    let paint_index = u32(in.params.w);
    var color = in.color;
    if (paint_index != 0u && mode < 2.5) {
        color = sample_paint(paint_index, in.world, in.pos.xy + u.region.xy * u.scale);
    }

    if (mode >= 2.5) {
        let out = outward;
        let edge_world = in.world - out * max(d, 0.0);
        // Re-sample authored material at the emitting edge rather than at the
        // outside fragment, which keeps gradients spatially attached to the
        // surface they tint.
        if (paint_index != 0u) {
            color = sample_paint(paint_index, edge_world, in.pos.xy + u.region.xy * u.scale);
        }
        let material_rgb = select(vec3<f32>(1.0), color.rgb / max(color.a, 1e-6), color.a > 1e-6);
        let a = in.spill_a;
        let b = in.spill_b;
        let l = incident(a, b, edge_world, true);
        let delta = vec3f(a.xy - edge_world, a.z);
        var response = select(l.z*l.z, 1.0, dot(delta, delta) < 1e-6);
        if (a.w == 1.0) { response = clamp(l.z + dot(out, l.xy), 0.0, 1.0); }
        if (in.spill_aux.x != 512.0) {
            let normal = normalize(vec3f(out * in.spill_aux.x, 1));
            response = max(response, dot(normal, l.xyz));
        }
        // The cone and radial response gate both the profile and flat terms.
        response *= l.w;
        if (mode > 3.0) {
            // Trace through the optical axis. Evaluating at the edge would make
            // an emitter inside the silhouette face away from every normal.
            let center = in.world - vec2f(rot.x*in.local.x - rot.y*in.local.y, rot.y*in.local.x + rot.x*in.local.y);
            let ray = incident(a, b, center, true);
            let planar = length(ray.xy);
            let facing = max(-dot(out, ray.xy) / max(planar, 1e-6), 0.0);
            let lobe = facing * facing * (1.0 - max(d, 0.0) / in.params.x);
            response = mix(response * scatter, ray.w * planar * lobe * lobe * lobe, mode - 3.0);
        }
        let tint = clamp(in.params.z, 0.0, 1.0);
        let filtered = in.spill_aux.yzw * mix(vec3<f32>(1.0), material_rgb, tint);
        // RGB energy with zero alpha: the normal premultiplied blend adds the
        // light without laying opaque coverage over surrounding content.
        return vec4<f32>(filtered * response * cov, 0.0);
    }

    if (face > 0u) {
        color = opaque_face(face, in, d, outward, color, aa, liquid);
    }
    // Color is premultiplied; scaling by coverage keeps it premultiplied.
    return color * cov;
}
