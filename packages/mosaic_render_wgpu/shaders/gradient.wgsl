// Paint sampling, shared by the shape and glyph pipelines.
//
// This file is prepended to shapes, glyphs and paint masks at module
// creation by paint_module_source in shaders.blood. The bind group differs
// between the two pipelines — the glyph pipeline already uses group 1 for its
// atlas — so `@group(PAINT_GROUP)` is substituted with the right index there
// too, alongside the Oklab matrices, which are built from `mosaic_core`'s
// constants so the CPU and GPU transforms cannot drift apart.
//
// # The model
//
// A paint is a *stack* of layers composited bottom-up. An instance carries the
// index of its stack's first layer in `params.w`; index 0 means "no stack",
// the fast path where the instance's own `color` is the whole paint and none of
// this runs. The first layer of a run carries the run's length.
//
// Coverage is applied by the *caller*, once, to the composited result — never
// per layer, or a two-layer fill would show a dark seam wherever anti-aliasing
// puts coverage below 1 (the edge of every rounded corner).

const PAINT_SOLID: u32 = 0u;
const PAINT_LINEAR: u32 = 1u;
const PAINT_RADIAL: u32 = 2u;
const PAINT_ANGULAR: u32 = 3u;
const PAINT_DIAMOND: u32 = 4u;
const PAINT_MESH: u32 = 5u;
const PAINT_CROSSFADE: u32 = 6u;
const PAINT_BEGIN: u32 = 7u;
const PAINT_END: u32 = 8u;

// Bit 8 of `kind`: composite the layer additively — summed rgb, coverage
// untouched. The low byte stays one of PAINT_*, so every kind read masks.
const PAINT_FLAG_ADD: u32 = 0x100u;
// Bit 9: composite the layer multiplicatively — what is below scaled by
// `mix(vec3(1), rgb, a)`, coverage untouched. A layer carries one flag or the
// other, never both.
const PAINT_FLAG_MUL: u32 = 0x200u;
const PAINT_KIND_MASK: u32 = 0xffu;

const SPACE_OKLAB: u32 = 0u;
const SPACE_OKLCH: u32 = 1u;
const SPACE_LINEAR: u32 = 2u;
const SPACE_SRGB: u32 = 3u;

const EXTEND_PAD: u32 = 0u;
const EXTEND_REPEAT: u32 = 1u;
const EXTEND_REFLECT: u32 = 2u;

const PAINT_TAU: f32 = 6.2831853;

struct PaintLayer {
    // One of PAINT_*.
    kind: u32,
    // One of SPACE_*.
    space: u32,
    // One of EXTEND_*.
    extend: u32,
    // Layers in this stack. Only the first layer of a run carries it.
    layer_count: u32,
    // Kind-dependent geometry, in logical pixels:
    //   solid     — non-premultiplied linear RGBA
    //   linear    — (from.xy, to.xy)
    //   radial    — (center.xy, radius.xy)
    //   angular   — (center.xy, from_angle, _)
    //   diamond   — (center.xy, half.xy)
    //   mesh      — (origin.xy, size.xy)
    //   crossfade — unused
    geom: vec4<f32>,
    // mesh — (cols, rows, _, _); crossfade — (t, _, _, _); otherwise unused.
    aux: vec4<f32>,
    // Range in `paint_stops`: gradient stops, or a mesh's row-major color grid.
    data_start: u32,
    data_count: u32,
    // Crossfade endpoints, as indices into `paint_layers`.
    child_a: u32,
    child_b: u32,
};

struct PaintStop {
    // Non-premultiplied linear RGBA.
    color: vec4<f32>,
    offset: f32,
    pad0: f32,
    pad1: f32,
    pad2: f32,
};

@group(PAINT_GROUP) @binding(0) var<storage, read> paint_layers: array<PaintLayer>;
@group(PAINT_GROUP) @binding(1) var<storage, read> paint_stops: array<PaintStop>;

// Built from mosaic_core::color's matrices; see the note at the top.
const PAINT_LINEAR_TO_LMS: mat3x3<f32> = mat3x3<f32>(PAINT_M_LINEAR_TO_LMS);
const PAINT_LMS_TO_OKLAB: mat3x3<f32> = mat3x3<f32>(PAINT_M_LMS_TO_OKLAB);
const PAINT_OKLAB_TO_LMS: mat3x3<f32> = mat3x3<f32>(PAINT_M_OKLAB_TO_LMS);
const PAINT_LMS_TO_LINEAR: mat3x3<f32> = mat3x3<f32>(PAINT_M_LMS_TO_LINEAR);

// Sign-preserving cube root: interpolation can push a coordinate out of gamut,
// and `pow` would return NaN there.
fn paint_cbrt(v: vec3<f32>) -> vec3<f32> {
    return sign(v) * pow(abs(v), vec3<f32>(1.0 / 3.0));
}

fn paint_linear_to_oklab(c: vec3<f32>) -> vec3<f32> {
    return PAINT_LMS_TO_OKLAB * paint_cbrt(PAINT_LINEAR_TO_LMS * c);
}

fn paint_oklab_to_linear(c: vec3<f32>) -> vec3<f32> {
    let lms = PAINT_OKLAB_TO_LMS * c;
    return PAINT_LMS_TO_LINEAR * (lms * lms * lms);
}

fn paint_srgb_encode(c: vec3<f32>) -> vec3<f32> {
    let lo = c * 12.92;
    let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
    return select(hi, lo, c <= vec3<f32>(0.0031308));
}

fn paint_srgb_decode(c: vec3<f32>) -> vec3<f32> {
    let lo = c / 12.92;
    let hi = pow((max(c, vec3<f32>(0.0)) + 0.055) / 1.055, vec3<f32>(2.4));
    return select(hi, lo, c <= vec3<f32>(0.04045));
}

// A color's coordinates in `space`. Oklch shares Oklab's rectangular
// coordinates: the two differ only in how a *pair* is interpolated (an arc
// versus a chord), not in where a single color sits.
fn paint_to_space(c: vec3<f32>, space: u32) -> vec3<f32> {
    if (space == SPACE_LINEAR) {
        return c;
    }
    if (space == SPACE_SRGB) {
        return paint_srgb_encode(c);
    }
    return paint_linear_to_oklab(c);
}

fn paint_from_space(c: vec3<f32>, space: u32) -> vec3<f32> {
    if (space == SPACE_LINEAR) {
        return c;
    }
    if (space == SPACE_SRGB) {
        return paint_srgb_decode(c);
    }
    return paint_oklab_to_linear(c);
}

// The signed angular delta from `a` to `b`, the short way round.
fn paint_shortest_arc(a: f32, b: f32) -> f32 {
    let d = (b - a) % PAINT_TAU;
    if (d > PAINT_TAU * 0.5) {
        return d - PAINT_TAU;
    }
    if (d < -PAINT_TAU * 0.5) {
        return d + PAINT_TAU;
    }
    return d;
}

// Mix two non-premultiplied linear colors in `space`. Mirrors
// `mosaic_render::mix` exactly, premultiplied weights included — that is what
// keeps a ramp to `transparent` from smearing through black, since a zero-alpha
// color's coordinates are black's.
fn paint_mix(a: vec4<f32>, b: vec4<f32>, t: f32, space: u32) -> vec4<f32> {
    let alpha = mix(a.a, b.a, t);
    var wa = 1.0 - t;
    var wb = t;
    if (alpha > 1e-7) {
        wa = (1.0 - t) * a.a / alpha;
        wb = t * b.a / alpha;
    }

    if (space == SPACE_OKLCH) {
        let x = paint_linear_to_oklab(a.rgb);
        let y = paint_linear_to_oklab(b.rgb);
        let xc = length(x.yz);
        let yc = length(y.yz);
        var xh = atan2(x.z, x.y);
        var yh = atan2(y.z, y.y);
        // A gray endpoint has no meaningful hue; borrow the other's so the ramp
        // doesn't swing through an arbitrary one.
        if (xc < 1e-4 && yc >= 1e-4) {
            xh = yh;
        } else if (yc < 1e-4 && xc >= 1e-4) {
            yh = xh;
        }
        let l = x.x * wa + y.x * wb;
        let c = xc * wa + yc * wb;
        let h = xh + paint_shortest_arc(xh, yh) * t;
        return vec4<f32>(paint_oklab_to_linear(vec3<f32>(l, c * cos(h), c * sin(h))), alpha);
    }

    let x = paint_to_space(a.rgb, space);
    let y = paint_to_space(b.rgb, space);
    return vec4<f32>(paint_from_space(x * wa + y * wb, space), alpha);
}

// Where `p` falls along a layer's ramp, before extend is applied.
fn paint_param(layer: PaintLayer, p: vec2<f32>) -> f32 {
    let kind = layer.kind & PAINT_KIND_MASK;
    if (kind == PAINT_LINEAR) {
        let a = layer.geom.xy;
        let d = layer.geom.zw - a;
        let len2 = dot(d, d);
        if (len2 < 1e-9) {
            return 0.0;
        }
        return dot(p - a, d) / len2;
    }
    if (kind == PAINT_RADIAL) {
        let r = max(layer.geom.zw, vec2<f32>(1e-6));
        return length((p - layer.geom.xy) / r);
    }
    if (kind == PAINT_ANGULAR) {
        let d = p - layer.geom.xy;
        // Screen y runs downward, so atan2 already sweeps clockwise on screen.
        let a = atan2(d.y, d.x) - layer.geom.z;
        // Already one full turn wide, so every extend mode is a no-op on it.
        return fract(a / PAINT_TAU);
    }
    // Diamond: the L1 metric, giving straight diagonal isolines.
    let h = max(layer.geom.zw, vec2<f32>(1e-6));
    let d = abs(p - layer.geom.xy) / h;
    return d.x + d.y;
}

fn paint_extend(t: f32, mode: u32) -> f32 {
    if (mode == EXTEND_REPEAT) {
        return fract(t);
    }
    if (mode == EXTEND_REFLECT) {
        let f = fract(t * 0.5) * 2.0;
        return select(f, 2.0 - f, f > 1.0);
    }
    return clamp(t, 0.0, 1.0);
}

// The ramp color at `t`, searching the layer's stops.
fn paint_ramp(layer: PaintLayer, t: f32) -> vec4<f32> {
    let start = layer.data_start;
    let count = layer.data_count;
    let first = paint_stops[start];
    if (count == 1u || t <= first.offset) {
        return first.color;
    }
    let last = paint_stops[start + count - 1u];
    if (t >= last.offset) {
        return last.color;
    }
    for (var i = 1u; i < count; i = i + 1u) {
        let b = paint_stops[start + i];
        if (b.offset > t) {
            let a = paint_stops[start + i - 1u];
            let span = b.offset - a.offset;
            var lt = 0.0;
            if (span > 1e-6) {
                lt = (t - a.offset) / span;
            }
            return paint_mix(a.color, b.color, lt, layer.space);
        }
    }
    return last.color;
}

// One-dimensional Catmull-Rom through four samples.
fn paint_spline(a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, d: vec4<f32>, t: f32) -> vec4<f32> {
    let t2 = t * t;
    let t3 = t2 * t;
    return 0.5 * ((2.0 * b)
        + (-a + c) * t
        + (2.0 * a - 5.0 * b + 4.0 * c - d) * t2
        + (-a + 3.0 * b - 3.0 * c + d) * t3);
}

// A mesh control color, in interpolation space and premultiplied so the spline's
// weights (which go negative) still handle alpha correctly.
fn paint_grid(layer: PaintLayer, cols: u32, x: i32, y: i32, max_x: i32, max_y: i32) -> vec4<f32> {
    let cx = u32(clamp(x, 0, max_x));
    let cy = u32(clamp(y, 0, max_y));
    let c = paint_stops[layer.data_start + cy * cols + cx].color;
    return vec4<f32>(paint_to_space(c.rgb, layer.space) * c.a, c.a);
}

// Row `y` of the grid, interpolated at the fraction `t` after column `x`.
fn paint_row(layer: PaintLayer, cols: u32, x: i32, y: i32, max_x: i32, max_y: i32, t: f32) -> vec4<f32> {
    return paint_spline(
        paint_grid(layer, cols, x - 1, y, max_x, max_y),
        paint_grid(layer, cols, x, y, max_x, max_y),
        paint_grid(layer, cols, x + 1, y, max_x, max_y),
        paint_grid(layer, cols, x + 2, y, max_x, max_y),
        t,
    );
}

fn paint_mesh(layer: PaintLayer, p: vec2<f32>) -> vec4<f32> {
    let cols = u32(layer.aux.x);
    let rows = u32(layer.aux.y);
    let max_x = i32(cols) - 1;
    let max_y = i32(rows) - 1;

    let size = max(layer.geom.zw, vec2<f32>(1e-6));
    let uv = clamp((p - layer.geom.xy) / size, vec2<f32>(0.0), vec2<f32>(1.0));
    let g = uv * vec2<f32>(f32(max_x), f32(max_y));
    let base = floor(g);
    let f = g - base;
    let x0 = i32(base.x);
    let y0 = i32(base.y);

    let v = paint_spline(
        paint_row(layer, cols, x0, y0 - 1, max_x, max_y, f.x),
        paint_row(layer, cols, x0, y0, max_x, max_y, f.x),
        paint_row(layer, cols, x0, y0 + 1, max_x, max_y, f.x),
        paint_row(layer, cols, x0, y0 + 2, max_x, max_y, f.x),
        f.y,
    );

    // Back out of the premultiplied interpolation space.
    let alpha = clamp(v.a, 0.0, 1.0);
    var rgb = v.rgb;
    if (alpha > 1e-7) {
        rgb = rgb / alpha;
    }
    return vec4<f32>(paint_from_space(rgb, layer.space), alpha);
}

// One layer's color at `p`, non-premultiplied. Never a crossfade — WGSL has no
// recursion, so `paint_layer` resolves those by calling this on each child.
fn paint_simple(index: u32, p: vec2<f32>) -> vec4<f32> {
    let layer = paint_layers[index];
    let kind = layer.kind & PAINT_KIND_MASK;
    if (kind == PAINT_SOLID) {
        return layer.geom;
    }
    if (kind == PAINT_MESH) {
        return paint_mesh(layer, p);
    }
    return paint_ramp(layer, paint_extend(paint_param(layer, p), layer.extend));
}

fn paint_layer(index: u32, p: vec2<f32>) -> vec4<f32> {
    let layer = paint_layers[index];
    if ((layer.kind & PAINT_KIND_MASK) == PAINT_CROSSFADE) {
        let a = paint_simple(layer.child_a, p);
        let b = paint_simple(layer.child_b, p);
        // Mix in premultiplied RGBA so dissolving between an opaque layer and a
        // transparent one never drags visible channels through zero-alpha black
        // before `sample_paint` premultiplies the result.
        let pa = vec4<f32>(a.rgb * a.a, a.a);
        let pb = vec4<f32>(b.rgb * b.a, b.a);
        let pm = mix(pa, pb, layer.aux.x);
        let rgb = select(vec3<f32>(0.0), pm.rgb / pm.a, pm.a > 1e-7);
        return vec4<f32>(rgb, pm.a);
    }
    return paint_simple(index, p);
}

// Interleaved gradient noise — cheap, and well distributed over a screen.
fn paint_noise(p: vec2<f32>) -> f32 {
    return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

// Break up the 8-bit banding a wide ramp would otherwise show.
//
// The surface is sRGB-encoded, so a quantisation step is worth far less in
// linear light down in the shadows than up in the highlights. `sqrt` approximates
// that curve's slope closely enough to size the noise per channel — cheaply,
// and without a full encode/decode round trip per fragment.
fn paint_dither(c: vec4<f32>, screen: vec2<f32>) -> vec4<f32> {
    let n = paint_noise(screen) - 0.5;
    let amp = sqrt(max(c.rgb, vec3<f32>(1e-4))) / 255.0;
    return vec4<f32>(c.rgb + amp * n, c.a);
}

// Fold premultiplied layers, including the result of an isolated stack.
// Additive light contributes energy without coverage. Multiplicative light
// scales existing energy by mix(white, straight_rgb, alpha).
fn paint_blend(dst: vec4<f32>, src: vec4<f32>, flags: u32) -> vec4<f32> {
    if ((flags & PAINT_FLAG_ADD) != 0u) {
        return vec4<f32>(dst.rgb + src.rgb, dst.a);
    }
    if ((flags & PAINT_FLAG_MUL) != 0u) {
        return vec4<f32>(dst.rgb * (vec3<f32>(1.0 - src.a) + src.rgb), dst.a);
    }
    return src + dst * (1.0 - src.a);
}

// `block` with one column replaced. FXC, the default shader compiler of Direct3D 12,
// cannot write a column by a computed index in a loop it is unable to unroll.
fn paint_store(block: mat4x4<f32>, column: u32, value: vec4<f32>) -> mat4x4<f32> {
    return mat4x4<f32>(
        select(block[0], value, column == 0u),
        select(block[1], value, column == 1u),
        select(block[2], value, column == 2u),
        select(block[3], value, column == 3u),
    );
}

// Normal nested stacks arrive flattened. A non-normal outer blend surrounds
// its children with BEGIN/END, saving the parent accumulator while its child
// layers composite over transparent black. The encoder caps nesting at 16.
fn sample_paint(index: u32, p: vec2<f32>, screen: vec2<f32>) -> vec4<f32> {
    let count = max(paint_layers[index].layer_count, 1u);
    var out = vec4<f32>(0.0);
    // Four matrix columns per block. The v29 SPIR-V writer decorates a
    // function-local array with ArrayStride, invalid for this storage class.
    var p0: mat4x4<f32>;
    var p1: mat4x4<f32>;
    var p2: mat4x4<f32>;
    var p3: mat4x4<f32>;
    var depth = 0u;
    for (var i = 0u; i < count; i++) {
        let flags = paint_layers[index + i].kind;
        let kind = flags & PAINT_KIND_MASK;
        if (kind == PAINT_BEGIN) {
            let column = depth & 3u;
            switch (depth >> 2u) {
                case 0u: { p0 = paint_store(p0, column, out); }
                case 1u: { p1 = paint_store(p1, column, out); }
                case 2u: { p2 = paint_store(p2, column, out); }
                default: { p3 = paint_store(p3, column, out); }
            }
            depth++;
            out = vec4<f32>(0.0);
        } else if (kind == PAINT_END) {
            depth--;
            let column = depth & 3u;
            var parent: vec4<f32>;
            switch (depth >> 2u) {
                case 0u: { parent = p0[column]; }
                case 1u: { parent = p1[column]; }
                case 2u: { parent = p2[column]; }
                default: { parent = p3[column]; }
            }
            out = paint_blend(parent, out, flags);
        } else {
            let s = paint_layer(index + i, p);
            out = paint_blend(out, vec4<f32>(s.rgb * s.a, s.a), flags);
        }
    }
    // Dither only the result. The caller applies geometry coverage once.
    return paint_dither(out, screen);
}
