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
    _pad: f32,
    region: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

// Polyline vertices for `KIND_PATH` instances, in logical pixels relative to
// the instance's center. Shares the paint bind group — see
// `paint_bind_group_layout`.
@group(PAINT_GROUP) @binding(2) var<storage, read> path_points: array<vec2<f32>>;

const TAU: f32 = 6.28318530718;

// Outline kinds, matching `instance.rs`. Carried in `clip_rot.w`, the lane the
// clip fields leave as padding, so no geometry costs a vertex attribute or an
// interstage variable — both scarce budgets on web and mobile.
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
    // sweep). Path: (point offset, point count, closed, _).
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
    // Clip shape, same layout as the drawn shape. Always a box.
    @location(6) clip_bounds: vec4<f32>,
    @location(7) clip_radii: vec4<f32>,
    @location(8) clip_exps: vec4<f32>,
    // (cos, sin, has_clip, outline kind).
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
var<private> CORNERS: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, inst: Inst) -> VsOut {
    let center = inst.bounds.xy;
    let half_size = inst.bounds.zw;
    let padding = inst.rot_misc.w;

    // Local coordinate, expanded so AA feather / stroke outset / shadow blur fit.
    let local = CORNERS[vi] * (half_size + vec2<f32>(padding, padding));

    // Rotate local -> world about the shape center.
    let c = inst.rot_misc.x;
    let s = inst.rot_misc.y;
    let rotated = vec2<f32>(c * local.x - s * local.y, s * local.x + c * local.y);
    let world = center + rotated;

    // Logical pixels -> clip space (screen y is downward). Nudge by half a
    // physical pixel so geometry samples at pixel centers (crisp axis-aligned
    // edges); `u.scale` converts that half physical pixel into logical units.
    let half_px = 0.5 / max(u.scale, 1e-6);
    let wp = world + vec2<f32>(half_px, half_px);
    let ndc = vec2<f32>(
        (wp.x - u.region.x) / u.region.z * 2.0 - 1.0,
        1.0 - (wp.y - u.region.y) / u.region.w * 2.0,
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local = local;
    out.world = world;
    out.half_size = half_size;
    out.radii = inst.radii;
    out.exps = inst.exps;
    out.color = inst.color;
    out.params = inst.params;
    out.rot_misc = inst.rot_misc;
    out.clip_bounds = inst.clip_bounds;
    out.clip_radii = inst.clip_radii;
    out.clip_exps = inst.clip_exps;
    out.clip_rot = inst.clip_rot;
    out.spill_a = inst.spill_a;
    out.spill_b = inst.spill_b;
    out.spill_aux = inst.spill_aux;
    return out;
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
fn pnorm(v: vec2<f32>, n: f32) -> f32 {
    if (is_circular(n)) {
        return length(v);
    }
    return pow(pow(v.x, n) + pow(v.y, n), 1.0 / n);
}

// Signed distance to a superellipse rounded box with per-corner radius/exponent,
// paired with the analytic magnitude of the field's gradient. `p` is in the
// shape's local frame; `.x` is the field (negative inside), `.y` is |∇field|.
//
// The field is a true distance only for n = 2; for other exponents |∇field| != 1,
// so callers divide the field by |∇| to recover a first-order distance estimate.
// Using the *analytic* gradient (rather than screen-space derivatives) keeps that
// estimate exact and smooth — no finite-difference spikes at concave cusps (which
// otherwise spawn phantom stroke bands) and no noise at the arc→edge junction.
fn sd_shape(p: vec2<f32>, half_size: vec2<f32>, radii: vec4<f32>, exps: vec4<f32>) -> vec2<f32> {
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
            let p_norm = pnorm(m, n);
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

    return vec2<f32>(field, length(grad));
}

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

// Distance to a polyline read from `path_points`, signed by the crossing rule
// when the outline is closed.
//
// `a` is (point offset, point count, closed, _), `b` is (cap, join, miter
// limit, _). The loop is over segments, so its cost is the authored point
// count — icons and diagrams sit in the tens, and the instance quad is the
// geometry's own bounding box, so the fragments paying for it are only the
// ones near the line.
//
// Taking the nearest segment is exactly a round join, so that one is free; a
// closed outline also miters on the inside either way, where the crossing sign
// carries the corner through. `JOIN_MITER` sharpens the outside, and does it
// here rather than in the stroke's band — the shape of a corner is a fact
// about the outline, not about how thickly it is drawn, so one join serves the
// fill, every stroke, and the shadow at once.
//
// An authored `corner:` radius is *not* here. It moves the outline rather than
// shaping a band along it, so it is built into the points before they ever
// reach the GPU — see `Outline::Cornered`, which is also what lets an exponent
// below 1 scoop the corner inward without the field having to stay a distance.
fn sd_path(p: vec2<f32>, a: vec4<f32>, b: vec4<f32>) -> vec2<f32> {
    let base = u32(a.x);
    let n = u32(a.y);
    if (n < 2u) {
        return vec2<f32>(1e30, 1.0);
    }
    let closed = a.z > 0.5;
    let segments = select(n - 1u, n, closed);

    var d = 1e30;
    var flip = 1.0;
    for (var i = 0u; i < segments; i = i + 1u) {
        let pa = path_points[base + i];
        let pb = path_points[base + (i + 1u) % n];
        let e = pb - pa;
        let w = p - pa;
        let t = clamp(dot(w, e) / max(dot(e, e), 1e-12), 0.0, 1.0);
        d = min(d, length(w - e * t));
        if (closed) {
            // Crossing count as a running sign: an upward and a downward edge
            // crossing the horizontal ray each flip it, so an odd number of
            // crossings ends up negative — inside. Each test is named rather
            // than packed into a `vec3<bool>`, whose comparison operators read
            // as a template argument list to the WGSL grammar.
            let below = p.y >= pa.y;
            let above = p.y < pb.y;
            let left = e.x * w.y > e.y * w.x;
            if ((below && above && left) || (!below && !above && !left)) {
                flip = -flip;
            }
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
            let v = path_points[base + k];
            let pv = p - v;
            let into = normalize(v - path_points[base + (k + n - 1u) % n]);
            let out = normalize(path_points[base + (k + 1u) % n] - v);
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
    return vec2<f32>(d * select(1.0, flip, closed), 1.0);
}

// The instance's outline, whichever one it is. Every arm returns the same
// (field, |∇field|) pair, so nothing downstream has to know which it got.
fn sd_geometry(
    p: vec2<f32>,
    half_size: vec2<f32>,
    a: vec4<f32>,
    b: vec4<f32>,
    kind: f32,
) -> vec2<f32> {
    if (kind <= KIND_BOX) {
        return sd_shape(p, half_size, a, b);
    }
    if (kind <= KIND_ELLIPSE) {
        return sd_ellipse(p, a);
    }
    return sd_path(p, a, b);
}

fn signed_distance(shape: vec2<f32>) -> f32 {
    // Field / |gradient| — a first-order distance estimate in logical pixels.
    return shape.x / max(shape.y, 1e-6);
}

fn spill_profile_slope(preset: f32) -> f32 {
    if (preset < 1.5) { return 2.0; }
    if (preset < 2.5) { return 0.0; }
    if (preset < 3.5) { return 3.14159265; }
    if (preset < 4.5) {
        let v = 0.999;
        let root = max(1.0 - v * v * v * v, 0.0);
        return v * v * v / max(sqrt(root) * sqrt(sqrt(root)), 0.001);
    }
    let v = 0.999;
    let root = max(1.0 - v * v * v * v, 0.0);
    return -v * v * v / max(sqrt(root) * sqrt(sqrt(root)), 0.001);
}

fn spill_spot_attenuation(cos_angle: f32, cos_cone: f32) -> f32 {
    let inner = cos_cone + (1.0 - cos_cone) * 0.25;
    let t = clamp((cos_angle - cos_cone) / max(inner - cos_cone, 1e-6), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

fn spill_radial_falloff(distance: f32, radius: f32) -> f32 {
    let r2 = radius * radius;
    if (r2 <= 1e-6) { return 0.0; }
    let x = clamp(1.0 - distance * distance / r2, 0.0, 1.0);
    return x * x;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let kind = in.clip_rot.w;
    let d = signed_distance(sd_geometry(in.local, in.half_size, in.radii, in.exps, kind));
    // One derivative pair serves both readers: spill fragments use the vector
    // itself to find the edge they emit from, and `aa` is its length — the
    // isotropic one-pixel filter width. Euclidean (L2) rather than `fwidth`'s
    // L1 sum |dx| + |dy|, which is ~41% larger where the gradient runs
    // diagonally (the 45° of a corner) than along an axis-aligned edge, so a
    // corner would anti-alias softer than its edges and read as a seam.
    // Derivative builtins must run in uniform control flow, so this stays
    // above every branch below.
    let grad_d = vec2<f32>(dpdx(d), dpdy(d));
    // `d` is already a unit-gradient logical-pixel distance field, so exact `1 / u.scale`
    // avoids 2x2-quad finite-difference jitter on tight rounded strokes and squircle corners.
    let aa = 1.0 / max(u.scale, 1e-4);
    let mode = in.rot_misc.z;

    var cov: f32;
    if (mode < 0.5) {
        // Fill.
        cov = clamp(0.5 - d / aa, 0.0, 1.0);
    } else if (mode < 1.5) {
        // Stroke: a band of uniform width around the `offset` isoline (logical px).
        let band = abs(d - in.params.x) - in.params.y * 0.5;
        cov = clamp(0.5 - band / aa, 0.0, 1.0);

        // End caps. Round is the band's own shape, so only the two flat caps
        // do anything: cut the band with a half-plane at each end of the
        // outline, pushed out by half a stroke width for `square`. A closed
        // outline has no ends, and neither does a box, so both skip this.
        if (abs(in.exps.x - CAP_ROUND) > 0.5) {
            var head = vec2<f32>(0.0, 0.0);
            var tail = vec2<f32>(0.0, 0.0);
            var head_dir = vec2<f32>(0.0, 0.0);
            var tail_dir = vec2<f32>(0.0, 0.0);
            var open = false;
            if (kind > 1.5) {
                // A polyline: the ends are its first and last vertices, and
                // the directions are the segments they belong to.
                if (in.radii.z < 0.5 && in.radii.y >= 2.0) {
                    let base = u32(in.radii.x);
                    let n = u32(in.radii.y);
                    head = path_points[base];
                    tail = path_points[base + n - 1u];
                    head_dir = normalize(path_points[base + 1u] - head);
                    tail_dir = normalize(tail - path_points[base + n - 2u]);
                    open = true;
                }
            } else if (kind > 0.5 && in.radii.w < TAU - 1e-4) {
                // An arc: the ends are where the sweep starts and stops, and
                // the directions are the ellipse's tangent there —
                // d/dθ (rx·cos θ, ry·sin θ).
                let r = max(in.radii.xy, vec2<f32>(1e-6, 1e-6));
                let a0 = in.radii.z;
                let a1 = in.radii.z + in.radii.w;
                head = vec2<f32>(r.x * cos(a0), r.y * sin(a0));
                tail = vec2<f32>(r.x * cos(a1), r.y * sin(a1));
                head_dir = normalize(vec2<f32>(-r.x * sin(a0), r.y * cos(a0)));
                tail_dir = normalize(vec2<f32>(-r.x * sin(a1), r.y * cos(a1)));
                open = true;
            }
            if (open) {
                let extend = select(0.0, in.params.y * 0.5, in.exps.x > 1.5);
                let before = -dot(in.local - head, head_dir) - extend;
                let after = dot(in.local - tail, tail_dir) - extend;
                cov = cov
                    * clamp(0.5 - before / aa, 0.0, 1.0)
                    * clamp(0.5 - after / aa, 0.0, 1.0);
            }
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
        var outward = select(1.0, 0.0, d < 0.0 || d > reach);
        if (fade > 1e-6 && d > core) {
            let radius = max(reach - core, 1e-6);
            let x = clamp(1.0 - ((d - core) * (d - core)) / (radius * radius), 0.0, 1.0);
            outward *= x * x;
        }
        cov = outward;
    }

    // Clip: multiply by the current clip shape's inside-coverage, where one is
    // set. The clip's own filter width would need a derivative, which cannot
    // sit behind a branch — but it does not need its own: `aa` is one screen
    // pixel measured on a unit-gradient distance field in logical pixels, and
    // the clip's field is the same kind of field under the same screen
    // transform, so one screen pixel spans the same logical distance in
    // either. Reusing it keeps the second `sd_shape` (and its `pow` calls) off
    // every unclipped fragment.
    if (in.clip_rot.z > 0.5) {
        let cc = in.clip_bounds.xy;
        let ch = in.clip_bounds.zw;
        let cco = in.clip_rot.x;
        let csi = in.clip_rot.y;
        let rel = in.world - cc;
        // Inverse rotation (transpose) into clip-local space.
        let cl = vec2<f32>(cco * rel.x + csi * rel.y, -csi * rel.x + cco * rel.y);
        let cd_raw = signed_distance(sd_shape(cl, ch, in.clip_radii, in.clip_exps));
        let cd = select(cd_raw, -cd_raw, in.clip_rot.z > 1.5);
        cov = cov * clamp(0.5 - cd / aa, 0.0, 1.0);
    }

    // Resolve the paint: a flat color rides on the instance, anything richer
    // (gradients, a stack of layers) is composited from the paint buffers.
    // Coverage is applied once, to the finished color — applying it per layer
    // would darken every anti-aliased edge.
    //
    // Spill re-samples at its emitting edge below and discards whatever this
    // produced, so it is skipped here — and spill quads, padded out to the
    // light's whole reach, are exactly where fragment counts peak.
    let paint_index = u32(in.params.w);
    var color = in.color;
    if (paint_index != 0u && mode < 2.5) {
        color = sample_paint(paint_index, in.world, in.pos.xy + u.region.xy * u.scale);
    }

    if (mode >= 2.5) {
        let out = normalize(grad_d);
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
        var light_dir = vec3<f32>(0.0, 0.0, 1.0);
        var flat_response = 0.0;
        var radial_response = 1.0;
        if (a.w < 0.5) {
            let planar = distance(edge_world, a.xy);
            let h2 = max(a.z * a.z, 0.0);
            flat_response = select(h2 / max(planar * planar + h2, 1e-6), 1.0, planar < 1e-3 && h2 < 1e-6);
            radial_response = spill_radial_falloff(planar, b.w);
            light_dir = normalize(vec3<f32>(a.xy - edge_world, a.z));
        } else if (a.w < 1.5) {
            light_dir = b.xyz;
            flat_response = clamp(b.z + dot(out, b.xy), 0.0, 1.0);
        } else {
            let pos = vec3<f32>(a.xy, a.z);
            light_dir = normalize(pos - vec3<f32>(edge_world, 0.0));
            let axis = normalize(vec3<f32>(b.xy, 0.0) - pos);
            let planar = distance(edge_world, a.xy);
            let h2 = max(a.z * a.z, 0.0);
            flat_response = h2 / max(planar * planar + h2, 1e-6);
            flat_response *= spill_spot_attenuation(dot(-light_dir, axis), b.z);
            radial_response = spill_radial_falloff(planar, b.w);
        }
        var response = flat_response;
        if (in.spill_aux.x > 0.5) {
            let slope = spill_profile_slope(in.spill_aux.x);
            let normal = normalize(vec3<f32>(out * slope, 1.0));
            response = max(response, max(dot(normal, light_dir), 0.0));
        }
        response *= radial_response;
        let tint = clamp(in.params.z, 0.0, 1.0);
        let filtered = in.spill_aux.yzw * mix(vec3<f32>(1.0), material_rgb, tint);
        // RGB energy with zero alpha: the normal premultiplied blend adds the
        // light without laying opaque coverage over surrounding content.
        return vec4<f32>(filtered * response * cov, 0.0);
    }

    // Color is premultiplied; scaling by coverage keeps it premultiplied.
    return color * cov;
}
