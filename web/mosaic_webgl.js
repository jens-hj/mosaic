// WebGL2 renderers. The resident engine draws whole frames on the canvas of the page, see
// mosaic_gpu_contract.js. The blitting driver draws on a scratch canvas, which Canvas2D copies
// synchronously. Colors use premultiplied, encoded sRGB. Light blends separately in linear space.
import {
    BOX_FLOATS, CLIP_WORDS, COVER, GLASS, ITEMS, ITEM_WORDS, PAGE_HEIGHT, PAGE_SLOTS, PAGE_WIDTH, PAINT, PAINTED,
    QUAD_FLOATS, SCRATCH_HEIGHT, SCRATCH_WIDTH, SurfacePool, CROP_SLOTS, cropRects, includeLight, pageSize,
    SURFACE, SURFACE_SLOT, SURFACE_WORDS, LIGHT_WORDS, SPILL_WORDS, packSurface,
} from "./mosaic_gpu_contract.js";
import { encode, packPaint } from "./mosaic_paint.js";
import { BLUR_TAPS, EMISSION, blurLevel, blurWeights, packBackdrop } from "./mosaic_web.js";

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const VERTEX = HEAD + `
vec2 corner() {
    int i = gl_VertexID;
    return vec2(i == 1 || i == 2 || i == 4, i == 2 || i == 4 || i == 5);
}
vec4 clip(vec2 world, vec2 viewport) {
    return vec4(world / viewport * vec2(2, -2) + vec2(-1, 1), 0, 1);
}
`;

const DECODE = `
vec3 decode(vec3 v) {
    return mix(pow((v + .055) / 1.055, vec3(2.4)), v / 12.92, lessThanEqual(v, vec3(.04045)));
}
`;

const FRAGMENT = HEAD + `
out vec4 result;
vec4 premul(vec4 c) { return vec4(c.rgb * c.a, c.a); }
vec3 encode(vec3 linear) {
    vec3 v = clamp(linear, 0., 1.);
    return mix(1.055 * pow(v, vec3(1. / 2.4)) - .055, v * 12.92, lessThanEqual(v, vec3(.0031308)));
}
float pnorm(vec2 v, float n) {
    if (abs(n - 2.) < 1e-4) return length(v);
    return pow(pow(v.x, n) + pow(v.y, n), 1. / n);
}
`;

const BOX_VERTEX = VERTEX + `
layout(location=0) in vec4 rect;
layout(location=1) in vec4 fill;
layout(location=2) in vec4 stroke;
layout(location=3) in vec4 geom;
uniform vec2 viewport;
out vec2 p;
flat out vec2 size;
flat out vec4 face, edge, shape;
void main() {
    size = .5 * rect.zw;
    p = (corner() * 2. - 1.) * (size + 1.);
    face = fill;
    edge = stroke;
    shape = geom;
    gl_Position = clip(rect.xy + size + p, viewport);
}
`;

const BOX_FRAGMENT = FRAGMENT + `
in vec2 p;
flat in vec2 size;
flat in vec4 face, edge, shape;
float boxDistance() {
    if (shape.z > .5) {
        vec2 h = max(size, 1e-4);
        float k = length(p / h);
        return k < 1e-5 ? -min(h.x, h.y) : k * (k - 1.) / max(length(p / (h * h)), 1e-5);
    }
    float r = min(shape.x, min(size.x, size.y));
    vec2 q = abs(p) - size + r;
    return pnorm(max(q, 0.), max(shape.y, 2.)) - r + min(max(q.x, q.y), 0.);
}
void main() {
    float d = boxDistance(), aa = max(fwidth(d), 1e-4);
    float band = abs(d + shape.w * .5) - shape.w * .5;
    float stroke = shape.w > 0. ? edge.a * clamp(.5 - band / aa, 0., 1.) : 0.;
    // packBox already encoded both colors.
    result = premul(face) * clamp(.5 - d / aa, 0., 1.) * (1. - stroke) + premul(vec4(edge.rgb, stroke));
}
`;

const FULLSCREEN = HEAD + `
void main() {
    gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0, 1);
}
`;

// Row zero of the uploaded image and of both reduction targets is the
// top of the source. Only geometry rendered to the output flips y.
const SAMPLING = FRAGMENT + `
uniform sampler2D source;
vec4 fetchAt(ivec2 p) {
    return texelFetch(source, clamp(p, ivec2(0), textureSize(source, 0) - 1), 0);
}
`;

const REDUCE = SAMPLING + `
uniform int blockSize;
uniform ivec2 inset;
void main() {
    ivec2 origin = ivec2(gl_FragCoord.xy) * blockSize - inset;
    vec4 sum = vec4(0);
    for (int y = 0; y < blockSize; ++y)
        for (int x = 0; x < blockSize; ++x)
            sum += premul(fetchAt(origin + ivec2(x, y)));
    result = sum / float(blockSize * blockSize);
}
`;

const BLUR = SAMPLING + `
uniform ivec2 axis;
uniform float sigma;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    int radius = min(int(ceil(3. * sigma)), 24);
    vec4 sum = fetchAt(p);
    float total = 1.;
    for (int i = 1; i <= radius; ++i) {
        float weight = exp(-float(i * i) / (2. * sigma * sigma));
        sum += weight * (fetchAt(p + axis * i) + fetchAt(p - axis * i));
        total += 2. * weight;
    }
    result = sum / total;
}
`;

// Same 25 vec4s as packBackdrop. Physical crop and logical ease are
// independent of the two unused viewport components in the v5 packer.
const GLASS_PARAMS = `
uniform vec4 params[25];
#define bounds params[0]
#define radii params[1]
#define exps params[2]
#define rotation params[3]
#define transform params[4]
#define refraction params[5]
#define displacement params[6]
#define lighting params[7]
`;

const GLASS_VERTEX = VERTEX + GLASS_PARAMS + `
out vec2 world;
void main() {
    vec2 cs = abs(rotation.xy);
    vec2 extent = vec2(dot(cs, bounds.zw), dot(cs.yx, bounds.zw)) + 1. / rotation.w;
    world = bounds.xy + (corner() * 2. - 1.) * extent;
    gl_Position = clip(world, params[8].xy);
}
`;

const GLASS_FRAGMENT = SAMPLING + GLASS_PARAMS + `
uniform vec2 crop;
uniform bool blurred;
float clipping() { return 1.; }
vec4 backdrop(vec2 logical) {
    vec2 texel = (logical * rotation.w - crop) / rotation.z;
    if (blurred) return textureLod(source, texel / vec2(textureSize(source, 0)), 0.);
    // The clear lens needs no full-surface conversion pass. SRGB8_ALPHA8
    // decodes each tap, then we premultiply before interpolating.
    ivec2 p = ivec2(floor(texel - .5));
    vec2 f = fract(texel - .5);
    return mix(mix(premul(fetchAt(p)), premul(fetchAt(p + ivec2(1, 0))), f.x),
               mix(premul(fetchAt(p + ivec2(0, 1))), premul(fetchAt(p + 1)), f.x), f.y);
}
` + optics();

/** What glass does with the `backdrop` that the shader before it can sample. */
function optics() { return `
in vec2 world;
uniform float easePx;
#define reliefDepth refraction.y
const float PI = 3.14159265;

` + fields() + rim() + lightingLobe() + `

vec3 litBy(int i, vec2 normal, float slope, float plateau) {
    vec4 a = params[i], b = params[i + 1], energy = params[i + 2], shape = params[i + 3];
    vec3 light = b.xyz;
    float attenuation = 1.;
    if (a.w < .5 || a.w > 1.5) {
        light = normalize(a.xyz - vec3(world, 0));
        if (a.w > 1.5) attenuation = cone(a, b, light);
        if (b.w > 0.) attenuation *= falloff(distance(a.xy, world), b.w);
    }
    return energy.rgb * attenuation * highlight(light, normal, slope, plateau, energy.w, shape, lighting.y);
}

void main() {
    vec2 rel = world - bounds.xy;
    float c = rotation.x, s = rotation.y;
    mat2 turn = mat2(c, s, -s, c);
    vec3 field = fieldGrad(rel * turn, bounds.zw, radii, exps);
    vec2 normal = turn * field.yz;
    float d = field.x, aa = 1. / rotation.w, mask = clamp(.5 - d / aa, 0., 1.) * clipping();
    if (mask <= 0.) discard;

    float bezel = easePx > 0. ? min(refraction.x, min(bounds.z, bounds.w)) : refraction.x;
    float thickness = refraction.y, ior = refraction.z, profile = refraction.w;
    bool rim = bezel > 0. && d >= -bezel;
    float bz = max(bezel, 1e-5), dx = min(.5 * aa / bz, 1.);
    float depth = easePx > 0. ? length(vec2(d, easePx)) : -d;
    float x = clamp(depth / bz, dx, 1.), slope = 0.;
    if (rim && thickness > 0.) slope = slopeAt(x, dx) * (thickness / bz);
    vec2 offset = vec2(0);
    if (displacement.x > 0. && displacement.w > .5) {
        vec2 toward = displacement.w < 1.5 ? -normal : normal;
        vec2 raw = toward * pow(clamp(1. + d / displacement.y, 0., 1.), displacement.z);
        offset = raw / max(length(raw), 1.) * displacement.x;
    }
    vec2 base = bounds.xy + (rel - transform.yz) / transform.x + offset;
    vec2 bend = vec2(0);
    vec4 color;
    if (rim && thickness > 0.) {
        float t = abs(slope), a = t * inversesqrt(1. + t * t);
        float fade = smoothstep(0., aa, d + bezel);
        if (easePx <= 0.) fade *= smoothstep(0., aa, -d);
        vec2 toward = -normal * (thickness * sign(slope) * fade);
        bend = toward * deflection(t, a, ior);
        float delta = (ior - 1.) * lighting.z * .25;
        if (easePx > 0.) color = easedRim(base, normal, d, bz, dx, fade, delta);
        else color = backdrop(base + bend);
        if (lighting.z > 0. && easePx <= 0.) {
            vec4 red = backdrop(base + toward * deflection(t, a, ior - delta));
            vec4 blue = backdrop(base + toward * deflection(t, a, ior + delta));
            float alpha = max((red.a + color.a + blue.a) / 3., max(red.r, max(color.g, blue.b)));
            color = vec4(red.r, color.g, blue.b, clamp(alpha, 0., 1.));
        }
    } else color = backdrop(base);
    if (lighting.w > .5 && (rim || profile < .5)) {
        vec2 shift = vec2(-normal.y, normal.x) * transform.w;
        vec4 r = backdrop(base + bend + shift), g = backdrop(base + bend), b = backdrop(base + bend - shift);
        vec4 split = vec4(r.r, g.g, b.b, max(r.a, max(g.a, b.a)));
        color = profile > .5 ? mix(color, split, smoothstep(0., aa, bezel)) : split;
    }
    if (bezel > 0.) {
        float plateau = smoothstep(.8, 1., x);
        for (int i = 0; i < int(lighting.x); ++i) color.rgb += litBy(9 + 4 * i, normal, slope, plateau);
    }
    result = vec4(encode(color.rgb / max(color.a, 1e-5)) * color.a, color.a) * mask;
}
`; }

function fields() { return `
vec3 fieldGrad(vec2 p, vec2 h, vec4 rs, vec4 powers) {
    int i = p.y < 0. ? (p.x < 0. ? 0 : 1) : (p.x < 0. ? 3 : 2);
    float r = min(rs[i], min(h.x, h.y)), n = powers[i];
    vec2 q = abs(p) - h + r, m = max(q, 0.), g;
    float raw;
    if (m.x > 0. && m.y > 0.) {
        float norm = pnorm(m, n);
        raw = norm - r;
        if (abs(n - 2.) < 1e-4) g = m / max(norm, 1e-6);
        else g = pow(max(norm, 1e-6), 1. - n) * pow(max(m, n < 1. ? .5 : 0.), vec2(n - 1.));
    } else {
        raw = m.x + m.y - r + min(max(q.x, q.y), 0.);
        g = q.x > q.y ? vec2(1, 0) : vec2(0, 1);
    }
    return vec3(raw, g * (step(vec2(0), p) * 2. - 1.)) / max(length(g), 1e-6);
}

`; }

function legacyProfile() { return `
float profileSlope(float x, float preset) {
    if (preset >= 3.5) {
        float v = clamp(1. - x, 0., .999), root = max(1. - v * v * v * v, 0.);
        float slope = v * v * v / max(sqrt(root) * sqrt(sqrt(root)), .001);
        return preset >= 4.5 ? -slope : slope;
    }
    if (preset >= 2.5) return PI * cos(PI * x);
    return preset > 1.5 ? 2. * x : 2. * (1. - x);
}
float surfaceHeight(float x) {
    if (refraction.w < 6.5)
        return 1. - x * x * (3. - 2. * x) - (6. / 34.) * pow(max(1. - x / (12. / 44.), 0.), 3.);
    float v = 1. - x;
    return 1. - v * v * v * v;
}
float slopeAt(float x, float dx) {
    if (refraction.w > 5.5) {
        float eps = max(1. / 1024., dx);
        return (surfaceHeight(min(x + eps, 1.)) - surfaceHeight(max(x - eps, 0.))) / (2. * eps);
    }
    return .5 * (profileSlope(max(x - .5 * dx, dx), refraction.w)
               + profileSlope(min(x + .5 * dx, 1.), refraction.w));
}
`; }

function materialProfile() { return `
// Height and signed analytic derivative, including the nonzero edge
// heights of Cove and CoveLens. Only glass filters the derivative.
vec2 profile(float x, int kind) {
    float v = 1. - x;
    if (kind == 0) return vec2(0);
    if (kind == 1 || kind == 8) return vec2(1. - v*v, 2.*v);
    if (kind == 2) return vec2(x*x, 2.*x);
    if (kind == 3) return vec2(sin(PI*x), PI*cos(PI*x));
    if (kind == 9) return vec2(v*v - 1., -2.*v);
    if (kind == 7) return vec2(1. - v*v*v*v, 4.*v*v*v);
    if (kind == 6) {
        float t = max(1. - x*(44./12.), 0.);
        return vec2(1. - x*x*(3. - 2.*x) - (6./34.)*t*t*t, -6.*x*v + (66./34.)*t*t);
    }
    float h = sqrt(sqrt(max(1. - v*v*v*v, 0.)));
    float w = min(v, .999), root = 1. - w*w*w*w;
    float slope = w*w*w / max(sqrt(root) * sqrt(sqrt(root)), .001);
    return kind == 4 ? vec2(h, slope) : vec2(1. - h, -slope);
}
float slopeAt(float x, float dx) {
    int code = int(refraction.w);
    return .5 * (profile(max(x - .5 * dx, dx), code).y + profile(min(x + .5 * dx, 1.), code).y);
}
`; }

function rim(material = false) { return `
float deflection(float t, float s, float ior) {
    float a = s / max(ior, 1.0001), b = a / sqrt(max(1. - a * a, 1e-6));
    return (t - b) / max(1. + t * b, 1e-6);
}
` + (material ? materialProfile() : legacyProfile()) + `
vec3 easedBend(float d, float bz, float dx, float delta) {
    float slope = slopeAt(clamp(length(vec2(d, easePx)) / bz, dx, 1.), dx) * reliefDepth / bz;
    ${material ? "slope = clamp(slope, -256., 256.);" : ""}
    float t = abs(slope), a = t * inversesqrt(1. + t * t), ior = refraction.z;
    if (delta <= 0.) return vec3(refraction.y * sign(slope) * deflection(t, a, ior));
    return refraction.y * sign(slope) * vec3(deflection(t, a, ior - delta),
        deflection(t, a, ior), deflection(t, a, ior + delta));
}
vec4 rimSample(vec2 at, vec2 normal, vec3 bend, float delta) {
    vec4 green = backdrop(at - normal * bend.y);
    if (delta <= 0.) return green;
    vec4 red = backdrop(at - normal * bend.x), blue = backdrop(at - normal * bend.z);
    return vec4(red.r, green.g, blue.b, (red.a + green.a + blue.a) / 3.);
}
// Match WebGPU's eased_rim: integrate along the normal over one physical pixel.
vec4 easedRim(vec2 base, vec2 normal, float d, float bz, float dx, float fade, float delta) {
    float aa = 1. / rotation.w;
    vec3 travel = abs(easedBend(d + .5 * aa, bz, dx, delta) - easedBend(d - .5 * aa, bz, dx, delta)) * fade;
    float texels = (max(travel.x, max(travel.y, travel.z)) + aa / transform.x) * rotation.w / rotation.z;
    int taps = int(clamp(ceil(texels), 1., 16.));
    vec4 color;
    // Most of the rim bends so evenly that its one tap is in the middle of the pixel.
    if (taps == 1) color = rimSample(base, normal, easedBend(d, bz, dx, delta) * fade, delta);
    else {
        vec4 sum = vec4(0);
        for (int i = 0; i < taps; ++i) {
            float along = aa * ((float(i) + .5) / float(taps) - .5);
            sum += rimSample(base + normal * (along / transform.x), normal, easedBend(d + along, bz, dx, delta) * fade, delta);
        }
        color = sum / float(taps);
    }
    color.a = clamp(max(color.a, max(color.r, max(color.g, color.b))), 0., 1.);
    return color;
}
`; }

function lightingLobe() { return `
float cone(vec4 a, vec4 b, vec3 light) {
    vec3 axis = vec3(b.xy, 0) - a.xyz;
    float angle = dot(-light, axis) * inversesqrt(max(dot(axis, axis), 1e-6));
    return smoothstep(0., max((1. - b.z) * .25, 1e-6), angle - b.z);
}
float falloff(float dist, float reach) {
    if (reach <= 0.) return 0.;
    float x = clamp(1. - dist * dist / (reach * reach), 0., 1.);
    return x * x;
}
float highlight(vec3 light, vec2 normal, float slope, float plateau, float wrap, vec4 shape, float gloss) {
    float ct = inversesqrt(slope * slope + 1.), st = slope * ct, ce = length(light.xy);
    float az = ce > 1e-5 ? dot(normal, light.xy / ce) : 1.;
    float nl = st * ce * az + ct * light.z, window = 1.;
    if (wrap >= 0.) {
        float facing = ce > 1e-5 && st < 0. ? -1. : 1.;
        nl = abs(st) * ce + ct * light.z;
        float angle = acos(clamp(az * facing, -1., 1.));
        float extent = clamp(wrap, 0., 1.) * PI, core = extent * (1. - clamp(shape.y, 0., 1.));
        window = mix(angle <= core ? 1. : falloff(angle - core, extent - core), 1., plateau);
    }
    nl = mix(nl, light.z, plateau);
    float cs = sqrt(max(1. - shape.x * shape.x, 0.));
    float lobe = nl >= cs ? 1. : nl * cs + sqrt(max(1. - nl * nl, 0.)) * shape.x;
    return pow(max(lobe, 1e-4), exp2(mix(3., 10., gloss))) * window;
}

`; }

// The same stagger, four edge planes, and ceramic/metal response as the
// WebGPU batch. Keep the lamp and noise in the batch's local coordinates.
const TILE_PARAMS = `
uniform vec2 origin, shadowOffset;
uniform vec3 light;
uniform float dpr, gloss;
uniform int pass;
const int SHADOW = 0, RELIEF = 1, HALO = 2;
const float haloRadius = 14.;
float reach(vec3 L) {
    return 1. / (1. + dot(L.xy, L.xy) / (4. * L.z * L.z));
}
float shine(vec3 n, vec3 L, float metal) {
    vec3 H = normalize(normalize(L) + vec3(0, 0, 1));
    float exponent = mix(110., 70., metal) * exp2(4. * gloss - 2.);
    return pow(max(dot(n, H), 0.), exponent) * min(2. * gloss, 1.);
}
`;

const TILE_VERTEX = VERTEX + TILE_PARAMS + `
layout(location=0) in vec4 p01;
layout(location=1) in vec4 p23;
layout(location=2) in vec4 material;
layout(location=3) in vec4 color;
uniform vec2 viewport;
uniform float time, progress, bloom;
out vec2 local;
flat out vec4 top, bottom, pose, pigment;
flat out float inner;
flat out vec4 normals01, normals23;
vec2 sideNormal(vec2 side, float winding) {
    float len = length(side);
    if (len < 1e-4) return vec2(0);
    return vec2(side.y, -side.x) * (winding / len);
}
void main() {
    float phase = clamp(material.z, 0., 1.);
    float t = clamp((progress - .66 * phase) / .34, 0., 1.);
    gl_Position = vec4(0, 0, 0, 1);
    if (t <= 0. || color.a <= 0.) return;
    float z = 1. - smoothstep(0., 1., t), lift = z * 46.;
    vec2 center = (p01.xy + p01.zw + p23.xy + p23.zw) * .25;
    vec2 to = center - vec2(0, .4 * lift);
    float pad = 1. / dpr;
    pose = vec4(material.xy, clamp(material.w, 0., 1.), z);
    pigment = vec4(color.rgb, color.a * min(t * 3., 1.));
    if (pass == SHADOW) {
        to = center + shadowOffset + (center - light.xy) * lift / light.z;
        pad = max(length(shadowOffset), 1.) * (1. + 2. * z);
    } else if (pass == HALO) {
        vec3 L = light - vec3(to, 0);
        pigment.a *= shine(normalize(vec3(.62 * pose.xy, 1.)), L, pose.z) * reach(L) * clamp(bloom, 0., 1.);
        if (pigment.a < .002) return;
        pad = haloRadius;
    }
    float angle = (material.x + .15 * sin(6. * time + phase * 6.2831853)) * z;
    float c = cos(angle), s = sin(angle);
    mat2 turn = mat2(c, s, -s, c) * (1. + .7 * z);
    vec2 a = to + turn * (p01.xy - center), b = to + turn * (p01.zw - center);
    vec2 e = to + turn * (p23.xy - center), f = to + turn * (p23.zw - center);
    top = vec4(a, b);
    bottom = vec4(e, f);
    inner = .25 * min(distance(a + f, b + e), distance(a + b, e + f));
    vec2 lo = min(min(a, b), min(e, f)), hi = max(max(a, b), max(e, f));
    if (any(lessThanEqual(hi + pad + origin, vec2(0))) || any(greaterThanEqual(lo - pad + origin, viewport))) return;
    vec2 u = e - a, v = f - b;
    float winding = u.x * v.y - u.y * v.x >= 0. ? 1. : -1.;
    normals01 = vec4(sideNormal(b - a, winding), sideNormal(e - b, winding));
    normals23 = vec4(sideNormal(f - e, winding), sideNormal(a - f, winding));
    local = mix(lo - pad, hi + pad, corner());
    gl_Position = clip(local + origin, viewport);
}
`;

const TILE_FRAGMENT = FRAGMENT + "float clipping() { return 1.; }" + TILE_PARAMS + tiles();

function tiles() { return `
in vec2 local;
flat in vec4 top, bottom, pose, pigment;
flat in float inner;
flat in vec4 normals01, normals23;
uniform vec4 bounds, lightColor;
uniform float ambient, bevel;
float hash(vec2 p) {
    p = fract(p * vec2(.1031, .1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
}
float noise(vec2 p) {
    vec2 i = floor(p), f = smoothstep(vec2(0), vec2(1), fract(p));
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
               mix(hash(i + vec2(0, 1)), hash(i + 1.), f.x), f.y);
}
// Distance and outward slopes of all four bevels, continuous across
// the diagonal even for skewed tiles.
vec3 facet(float width) {
    vec2 p[4] = vec2[4](top.xy, top.zw, bottom.xy, bottom.zw);
    vec2 normals[4] = vec2[4](normals01.xy, normals01.zw, normals23.xy, normals23.zw);
    vec2 lean = vec2(0);
    float inside = 1e4;
    for (int i = 0; i < 4; ++i) {
        vec2 n = normals[i];
        if (n == vec2(0)) continue;
        float d = dot(p[i] - local, n);
        inside = min(inside, d);
        if (width > 0.) lean += n * clamp(1. - d / width, 0., 1.);
    }
    return vec3(lean, inside);
}
void main() {
    vec2 h = bounds.zw * .5, q = abs(local + origin - bounds.xy - h) - h;
    float coverage = clamp(.5 - max(q.x, q.y) * dpr, 0., 1.) * clipping();
    vec3 side = facet(pass == RELIEF ? min(bevel, inner * .5) : 0.);
    vec3 key = lightColor.rgb * lightColor.a, c = pigment.rgb;
    if (pass == SHADOW) {
        float soft = max(length(shadowOffset), 1.) * (1. + 2. * pose.w);
        result = vec4(0, 0, 0, .62 * pigment.a * smoothstep(-.5 * soft, .5 * soft, side.z) * coverage);
        return;
    }
    if (pass == HALO) {
        float fade = clamp(1. + min(side.z, 0.) / haloRadius, 0., 1.);
        vec3 glow = clamp(mix(key, c, .4) * (.3 * pigment.a * fade * fade), 0., 1.);
        result = vec4(glow, max(glow.r, max(glow.g, glow.b))) * coverage;
        return;
    }
    float alpha = pigment.a * clamp(side.z * dpr + .5, 0., 1.) * coverage;
    if (alpha <= 0.) discard;
    vec2 g = vec2(noise((local + vec2(1, 0)) * .34), noise((local + vec2(0, 1)) * .34)) - noise(local * .34);
    float metal = pose.z, relief = clamp(bevel, 0., 1.);
    vec3 n = normalize(vec3(pose.xy * .62 + side.xy * .85 - relief * mix(.24, .75, metal) * g, 1.));
    vec3 L = light - vec3(local, 0);
    float at = reach(L), dif = max(dot(n, normalize(L)), 0.);
    float sp = shine(n, L, metal), soft = pow(dif, 14.) * min(2. * gloss, 1.);
    vec3 R = normalize(vec3(.78, -.42, .3));
    float rim = pow(max(dot(n, normalize(R + vec3(0, 0, 1))), 0.), 26.);
    float sky = smoothstep(-.35, .45, -n.y + n.x * .3), skyLight = ambient / .35;
    vec3 warm = mix(vec3(1), key, .6);
    vec3 ceramic = c * (skyLight * (.17 + .15 * sky) + 1.25 * dif * at * warm)
                 + (key * .55 + c * 2.4) * (sp * .75 + soft * .07) * at;
    vec3 gold = c * (skyLight * (.24 + .4 * sky * sky) + .72 * dif * at * warm)
              + (c * .75 * warm + .25 * key) * (sp * 1.9 + soft * .52) * at + c * rim * .3;
    vec3 lit = mix(ceramic, gold, metal) + vec3(1., .42, .38) * rim * .05 + c * .75 * pose.w * at;
    lit *= mix(1., .82 + .18 * smoothstep(0., 1.6, side.z), relief);
    result = vec4(encode(lit) * alpha, alpha);
}
`; }

// ---- resident engine ----

// Words of four floats in rows: clips and paints first, then the items.
const STORE_WIDTH = 512;
const STORE = `
uniform sampler2D store;
vec4 word(int i) { return texelFetch(store, ivec2(i & ${STORE_WIDTH - 1}, i >> ${Math.log2(STORE_WIDTH)}), 0); }
`;
const constants = (prefix, values) => Object.entries(values).map(([name, value]) => `const int ${prefix}${name} = ${value};\n`).join("");

// Surfaces of the engine have their top row first, so gl_FragCoord counts
// from the top left like everything else. Only the last copy turns them.
const DOWN = VERTEX.replace("vec2(2, -2) + vec2(-1, 1)", "2. - 1.");

const ITEM_VERTEX = DOWN + STORE + `
uniform int first;
uniform vec2 extent;
flat out ivec4 how;
flat out vec4 a, b, c, d, color, more;
void main() {
    int i = first + gl_InstanceID * ${ITEM_WORDS};
    vec4 quad = word(i);
    how = ivec4(word(i + 1));
    a = word(i + 2);
    b = word(i + 3);
    c = word(i + 4);
    d = word(i + 5);
    color = word(i + 6);
    more = word(i + 7);
    gl_Position = clip(mix(quad.xy, quad.zw, corner()), extent);
}
`;

// Nearest RGBA8 samples. Carry between the two distance bytes makes filtering
// before decoding incorrect. The atlas has a gutter even at zero padding.
const ATLAS = `
vec2 unit2(vec2 v) { return v * inversesqrt(max(dot(v, v), 1e-12)); }
vec3 sampleField(sampler2D page, ivec2 at) {
    vec4 bytes = floor(texelFetch(page, at, 0) * 255. + .5);
    return vec3((dot(bytes.rg, vec2(1, 256)) - 32768.) * .125, bytes.ba / 127.5 - 1.);
}
vec3 atlasField(sampler2D page, vec2 uv) {
    ivec2 last = textureSize(page, 0) - 1;
    vec2 pos = uv * vec2(last + 1) - .5;
    vec2 bounded = clamp(pos, vec2(0), vec2(last));
    ivec2 a = ivec2(bounded), b = min(a + 1, last);
    vec2 t = fract(bounded);
    vec3 f = mix(mix(sampleField(page, a), sampleField(page, ivec2(b.x, a.y)), t.x),
                 mix(sampleField(page, ivec2(a.x, b.y)), sampleField(page, b), t.x), t.y);
    // Outside the padded field continue away from the closest edge, never
    // stretch a border texel into an infinite strip of spill.
    vec2 n = length(f.yz) > .01 ? unit2(f.yz) : vec2(0, 1);
    if (pos == bounded) return vec3(f.x, n);
    vec2 v = pos - bounded + n * f.x;
    return vec3(length(v), unit2(v));
}
`;

// How much of a pixel outlines and clips leave.
const COVERED = STORE + `
uniform sampler2D clipMask;
uniform bool masked;
float contourCoverage() { return masked ? texelFetch(clipMask, ivec2(gl_FragCoord.xy), 0).r : 1.; }
float along(float at, float reach) { return clamp(min(at + .5, reach) - max(at - .5, -reach), 0., 1.); }
float distanceTo(vec2 p, vec2 h, vec4 radii, vec4 exps) {
    int i = p.y < 0. ? (p.x < 0. ? 0 : 1) : (p.x < 0. ? 3 : 2);
    float r = min(radii[i], min(h.x, h.y)), n = exps[i];
    vec2 q = abs(p) - h + r, m = max(q, 0.);
    if (m.x > 0. && m.y > 0. && abs(n - 2.) > 1e-4) {
        float norm = pnorm(m, n);
        vec2 g = pow(max(norm, 1e-6), 1. - n) * pow(max(m, n < 1. ? .5 : 0.), vec2(n - 1.));
        return (norm - r) / max(length(g), 1e-6);
    }
    return length(m) - r + min(max(q.x, q.y), 0.);
}
float band(float d, float half_) {
    return half_ > 0. ? clamp(.5 - d + half_, 0., 1.) - clamp(.5 - d - half_, 0., 1.) : clamp(.5 - d, 0., 1.);
}
float inBox(vec2 p, vec2 h, vec4 radii, vec4 exps, float half_) {
    if (half_ <= 0. && radii == vec4(0)) return along(p.x, h.x) * along(p.y, h.y);
    return band(distanceTo(p, h, radii, exps), half_);
}
float inEllipse(vec2 p, vec2 h, float half_) {
    h = max(h, 1e-4);
    float k = length(p / h);
    return band(k < 1e-5 ? -min(h.x, h.y) : k * (k - 1.) / max(length(p / (h * h)), 1e-5), half_);
}
vec2 turned(vec2 p, vec2 cs) { return vec2(dot(p, cs), dot(p, vec2(-cs.y, cs.x))); }
float clippedBy(int at, int count) {
    float all = 1.;
    for (int i = at; i < at + count * ${CLIP_WORDS}; i += ${CLIP_WORDS}) {
        vec4 box = word(i), turn = word(i + 3);
        float inside = inBox(turned(gl_FragCoord.xy - box.xy, turn.xy), box.zw, word(i + 1), word(i + 2), 0.);
        all *= turn.z > .5 ? 1. - inside : inside;
    }
    return all;
}
`;

const SLOTS = Array.from({ length: PAGE_SLOTS }, (_, i) => i);
const ITEM_COVER = FRAGMENT + COVERED + constants("", COVER) + `
flat in ivec4 how;
flat in vec4 a, b, c, d, color, more;
uniform sampler2D ${SLOTS.map(i => `page${i}`).join(", ")};
vec4 texel(ivec2 at) {
    ${SLOTS.slice(1).map(i => `if (how.y == ${i}) return texelFetch(page${i}, at, 0);`).join("\n    ")}
    return texelFetch(page0, at, 0);
}
float filtered(vec2 at) {
    at = (b.xy + at) / vec2(${PAGE_WIDTH}, ${PAGE_HEIGHT});
    ${SLOTS.slice(1).map(i => `if (how.y == ${i}) return textureLod(page${i}, at, 0.).r;`).join("\n    ")}
    return textureLod(page0, at, 0.).r;
}
// Leaves out the rows and columns that the sprite does without.
ivec2 inSprite() {
    ivec2 at = ivec2(gl_FragCoord.xy) - ivec2(a.xy), cut = ivec2(b.zw);
    return ivec2(b.xy) + ivec2(at.x < cut.x ? at.x : max(cut.x, at.x - int(a.z)), at.y < cut.y ? at.y : max(cut.y, at.y - int(a.w)));
}
float covered() {
    float all = 1.;
    if (how.x == MASK) all = texel(inSprite()).r;
    else if (how.x == SMOOTH) {
        vec2 at = (gl_FragCoord.xy - a.xy) * c.x;
        at = mix(at, max(b.zw, at - a.zw), greaterThan(at, b.zw));
        all = filtered(clamp(at, vec2(.5), c.yz - .5));
    } else if (how.x == ROUND) all = inBox(turned(gl_FragCoord.xy - a.xy, d.xy), a.zw, b, c, d.z);
    else if (how.x == ELLIPSE) all = inEllipse(turned(gl_FragCoord.xy - a.xy, d.xy), a.zw, d.z);
    return how.w > 0 ? all * clippedBy(how.z, how.w) : all;
}
`;

const fragmentShader = (source, lanes) => ITEM_COVER + `
uniform float dpr;
${source}
void main() {
    vec2 size = 2. * a.zw;
    vec2 uv = turned(gl_FragCoord.xy - a.xy, d.xy) / size + .5;
    vec4 params[${lanes}];
    for (int i = 0; i < ${lanes}; ++i) params[i] = word(int(more.x) + i);
    vec4 rgba = mosaic_fill(uv, size / dpr, dpr, params);
    float alpha = clamp(rgba.a, 0., 1.) * covered() * contourCoverage();
    result = vec4(encode(rgba.rgb) * alpha, alpha);
}
`;

const ITEM_FRAGMENT = ITEM_COVER + `
float boxDistance() {
    vec2 p = gl_FragCoord.xy - a.xy, size = a.zw;
    if (b.z > .5) {
        vec2 h = max(size, 1e-4);
        float k = length(p / h);
        return k < 1e-5 ? -min(h.x, h.y) : k * (k - 1.) / max(length(p / (h * h)), 1e-5);
    }
    float r = min(b.x, min(size.x, size.y));
    vec2 q = abs(p) - size + r;
    return pnorm(max(q, 0.), max(b.y, 2.)) - r + min(max(q.x, q.y), 0.);
}
void main() {
    // Derivatives are only defined where all pixels of a quad come by.
    float d = how.x == BOX ? boxDistance() : 0., aa = max(fwidth(d), 1e-4);
    if (how.x == BOX) {
        float rim = abs(d + b.w * .5) - b.w * .5;
        float stroke = b.w > 0. ? more.a * clamp(.5 - rim / aa, 0., 1.) : 0.;
        result = premul(color) * clamp(.5 - d / aa, 0., 1.) * (1. - stroke) + premul(vec4(more.rgb, stroke));
        if (how.w > 0) result *= clippedBy(how.z, how.w);
        result = floor(result * 255. + .5) / 255.;
    } else if (how.x == COLOR) {
        result = texel(inSprite()) * color.a;
        if (how.w > 0) result *= clippedBy(how.z, how.w);
    } else result = color * covered();
    result *= contourCoverage();
}
`;

// Paints of mosaic_paint.js, see `packPaint` for the words.
const PAINT_FUNCTIONS = DECODE + constants("P_", PAINT) + `
const float PI = 3.14159265;
vec3 fromOklab(vec3 c) {
    vec3 v = vec3(c.x + .39633778 * c.y + .21580376 * c.z, c.x - .105561346 * c.y - .06385417 * c.z, c.x - .08948418 * c.y - 1.2914855 * c.z);
    v = v * v * v;
    return vec3(4.0767417 * v.x - 3.3077116 * v.y + .23096994 * v.z, -1.268438 * v.x + 2.6097574 * v.y - .34131938 * v.z,
        -.0041960863 * v.x - .7034186 * v.y + 1.7076147 * v.z);
}
vec3 fromSpace(vec3 c, int space) {
    if (space == 2) return c;
    if (space == 3) return decode(c);
    return fromOklab(space == 1 ? vec3(c.x, c.y * cos(c.z), c.y * sin(c.z)) : c);
}
float extended(float t, int mode) {
    if (mode == 1) return fract(t);
    if (mode == 2) return 1. - abs(1. - fract(t * .5) * 2.);
    return clamp(t, 0., 1.);
}
vec4 ramp(int stops, int count, int space, float t) {
    if (count == 0) return vec4(0);
    int next = 0;
    while (next < count && (next == 0 ? t > word(stops + 1).x : t >= word(stops + 2 * next + 1).x)) ++next;
    int i = stops + 2 * max(next - 1, 0), j = stops + 2 * min(next, count - 1);
    vec4 x = word(i), y = word(j);
    float from = word(i + 1).x, span = word(j + 1).x - from, f = span > 1e-6 ? (t - from) / span : 0.;
    float alpha = mix(x.a, y.a, f);
    float wx = alpha > 1e-7 ? (1. - f) * x.a / alpha : 1. - f, wy = alpha > 1e-7 ? f * y.a / alpha : f;
    vec3 color = x.xyz * wx + y.xyz * wy;
    if (space == 1) {
        // Gray has no hue of its own.
        float from_ = x.y < 1e-4 && y.y >= 1e-4 ? y.z : x.z, to = y.y < 1e-4 && x.y >= 1e-4 ? x.z : y.z;
        float arc = to - from_;
        if (arc > PI) arc -= 2. * PI;
        if (arc < -PI) arc += 2. * PI;
        color.z = from_ + arc * f;
    }
    return vec4(fromSpace(color, space) * alpha, alpha);
}
vec4 spline(vec4 p, vec4 q, vec4 r, vec4 s, float t) {
    return .5 * (2. * q + (r - p) * t + (2. * p - 5. * q + 4. * r - s) * t * t + (3. * q - p - 3. * r + s) * t * t * t);
}
vec4 mesh(int colors, ivec2 size, int space, vec2 at) {
    vec2 g = clamp(at, 0., 1.) * vec2(size - 1), f = fract(g);
    ivec2 cell = ivec2(floor(g));
    vec4 rows[4];
    for (int j = 0; j < 4; ++j) {
        int row = colors + clamp(cell.y + j - 1, 0, size.y - 1) * size.x;
        rows[j] = spline(word(row + max(cell.x - 1, 0)), word(row + cell.x),
            word(row + min(cell.x + 1, size.x - 1)), word(row + min(cell.x + 2, size.x - 1)), f.x);
    }
    vec4 v = spline(rows[0], rows[1], rows[2], rows[3], f.y);
    float alpha = clamp(v.a, 0., 1.);
    return vec4(fromSpace(alpha > 1e-7 ? v.rgb / alpha : v.rgb, space) * alpha, alpha);
}
vec4 blend(vec4 below, vec4 top, int mode) {
    if (mode == 256) return vec4(below.rgb + top.rgb, below.a);
    if (mode == 512) return vec4(below.rgb * (1. - top.a + top.rgb), below.a);
    return top + below * (1. - top.a);
}
vec4 painted(int i, int count, vec2 p) {
    vec4 all = vec4(0), held[4];
    int depth = 0;
    for (; count > 0; --count) {
        vec4 op = word(i), at = word(i + 1);
        ivec4 how_ = ivec4(word(i + 2));
        int code = int(op.x), stops = i + 3;
        i += 3 + int(op.w) * (code == P_MESH ? 1 : 2);
        vec4 one;
        if (code == P_PUSH) {
            held[min(depth++, 3)] = all;
            all = vec4(0);
            continue;
        }
        if (code == P_POP) {
            one = all;
            all = held[min(--depth, 3)];
        } else if (code == P_SOLID) one = at;
        else if (code == P_MESH) one = mesh(stops, how_.zw, how_.x, (p - at.xy) * at.zw);
        else {
            vec2 v = p - at.xy;
            float t = code == P_LINE ? dot(v, at.zw) : code == P_RADIAL ? length(v * at.zw) :
                code == P_DIAMOND ? abs(v.x) * at.z + abs(v.y) * at.w :
                v == vec2(0) ? fract(-at.z / (2. * PI)) : fract((atan(v.y, v.x) - at.z) / (2. * PI));
            one = ramp(stops, int(op.w), how_.x, extended(t, how_.y));
        }
        all = blend(all, one * op.z, int(op.y));
    }
    return all;
}
`;
// Keep light above coverage (in particular zero-alpha spill) when
// converting between the encoded canvas and linear material compositing.
const LINEAR_COLOR = `
vec4 linearColor(vec4 encoded) {
    vec3 covered = min(encoded.rgb, encoded.a);
    return vec4(decode(covered / max(encoded.a, 1e-6)) * encoded.a + decode(encoded.rgb - covered), encoded.a);
}
vec4 displayColor(vec4 sum) {
    vec3 covered = encode(sum.rgb / max(sum.a, 1e-6)) * sum.a;
    return vec4(covered + encode(max(sum.rgb - sum.a, 0.)), sum.a);
}
`;
const COMPOSITE = LINEAR_COLOR + `
uniform sampler2D destination;
uniform ivec2 destOrigin;
uniform bool lighting;
vec4 overDestination(vec4 top) {
    if (lighting) return top;
    vec4 dst = texelFetch(destination, ivec2(gl_FragCoord.xy) - destOrigin, 0);
    return displayColor(top + linearColor(dst) * (1. - top.a));
}
`;
const PAINT_FRAGMENT = ITEM_COVER + PAINT_FUNCTIONS + COMPOSITE + `
uniform bool emitting;
uniform float dpr;
uniform sampler2D picture;
// The canvas spreads the error of a gradient over 8 by 8 pixels.
float dither() {
    ivec2 at = ivec2(gl_FragCoord.xy);
    int m = (at.x & 1) << 4 | (at.x & 2) << 1 | (at.x & 4) >> 2 | (at.y & 1) << 5 | (at.y & 2) << 2 | (at.y & 4) >> 1;
    return (float(m) / 64. - 63. / 128.) / 255.;
}
float level(float v) { return clamp(ceil(v * 255. - .004), 0., 255.) / 255.; }
vec3 level3(vec3 v) { return vec3(level(v.r), level(v.g), level(v.b)); }
void main() {
    int at = int(more.x);
    vec4 op = word(at);
    if (emitting) {
        float mask = clippedBy(how.z, how.w) * contourCoverage();
        ivec2 pixel = ivec2(gl_FragCoord.xy);
        if (how.x == MASK) mask *= texel(ivec2(b.xy) + clamp(pixel - ivec2(a.xy), ivec2(0), ivec2(a.zw) - 1)).r;
        vec3 light = texelFetch(picture, pixel, 0).rgb;
        result = overDestination(vec4(light * (op.z * mask), 0));
        return;
    }
    float all = covered() * contourCoverage();
    if (all <= 0.) discard;
    vec2 p = gl_FragCoord.xy / dpr;
    if (int(op.x) == P_PICTURE) {
        vec4 place = word(at + 1), uv = word(at + 2), size = word(at + 3);
        vec2 q = uv.xy + (turned(p - place.xy, place.zw) * size.xy + .5) * uv.zw;
        vec4 pixel = size.z > .5 ? texelFetch(picture, ivec2(gl_FragCoord.xy), 0) : textureLod(picture, q, 0.);
        result = pixel * (op.z * all);
        // Match the box pass's byte rounding for fractional layer opacity.
        if (size.z > .5) result = floor(result * 255. + .5) / 255.;
        return;
    }
    vec4 c = painted(at, int(more.y), p);
    vec3 cover = min(c.rgb, c.a), light = c.rgb - cover;
    cover = encode(cover / max(c.a, 1e-7));
    if (more.z > .5) {
        // Paints that a canvas has no gradient for have whole levels, like the pictures it takes.
        c.a = level(c.a);
        result = vec4(floor(level3(cover) * c.a * 255. + .5) / 255., c.a);
        // Light ends at white before an edge takes its part of it.
        if (max(light.r, max(light.g, light.b)) > 1. / 512.) result.rgb = min(result.rgb + level3(encode(light)), 1.);
    } else result = vec4(clamp(cover * c.a + dither(), 0., c.a), c.a);
    result *= all;
}
`;

// Part of a surface from its texel `origin`, as if nothing were past `last`.
const PART = FRAGMENT + DECODE + LINEAR_COLOR + `
uniform sampler2D source;
uniform ivec2 origin, last;
vec4 fetchAt(ivec2 p) { return texelFetch(source, origin + clamp(p, ivec2(0), last), 0); }
`;
// What clear glass looks at. The target encodes the colors again, and
// decodes them when it is sampled, so they mix as light.
const CAPTURE = PART + `
uniform sampler2D glow;
uniform bool lit;
vec4 capture(ivec2 p) {
    vec4 color = linearColor(fetchAt(p));
    if (lit) color.rgb += texelFetch(glow, origin + clamp(p, ivec2(0), last), 0).rgb;
    return color;
}
`;
const ROW_VERTEX = VERTEX + `
uniform vec4 rects[${CROP_SLOTS}];
uniform vec2 size;
flat out ivec2 shift;
void main() {
    vec4 rect = rects[gl_InstanceID];
    vec2 origin = vec2(0);
    for (int i = 0; i < gl_InstanceID; ++i) origin.x += rects[i].z;
    shift = ivec2(rect.xy - origin);
    gl_Position = vec4((origin + corner() * rect.zw) / size * 2. - 1., 0, 1);
}
`;
const ROW_FRAGMENT = FRAGMENT + DECODE + LINEAR_COLOR + `
uniform sampler2D source;
flat in ivec2 shift;
void main() { result = linearColor(texelFetch(source, ivec2(gl_FragCoord.xy) + shift, 0)); }
`;
const LOOK_FRAGMENT = CAPTURE + `
void main() { result = capture(ivec2(gl_FragCoord.xy)); }
`;
const SHRINK_FRAGMENT = CAPTURE + `
uniform int blockSize;
void main() {
    ivec2 at = ivec2(gl_FragCoord.xy) * blockSize;
    vec4 sum = vec4(0);
    for (int y = 0; y < blockSize; ++y)
        for (int x = 0; x < blockSize; ++x)
            sum += capture(at + ivec2(x, y));
    result = sum / float(blockSize * blockSize);
}
`;
const PRESENT_LIGHT = FRAGMENT + DECODE + LINEAR_COLOR + `
uniform sampler2D source, glow;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    p.y = textureSize(source, 0).y - 1 - p.y;
    vec4 color = linearColor(texelFetch(source, p, 0));
    color.rgb += texelFetch(glow, p, 0).rgb;
    result = displayColor(color);
}
`;
const SOFTEN_FRAGMENT = PART + `
uniform ivec2 axis;
uniform int radius;
uniform float weights[${BLUR_TAPS + 1}];
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec4 sum = fetchAt(p);
    for (int i = 1; i <= radius; ++i) sum += weights[i] * (fetchAt(p + axis * i) + fetchAt(p - axis * i));
    result = sum * weights[0];
}
`;
const STAMP_FRAGMENT = PART + `
uniform bool colored;
void main() {
    vec4 c = texelFetch(source, origin + ivec2(gl_FragCoord.xy), 0);
    result = colored ? c : c.aaaa;
}
`;

const CLIPPED = `
uniform ivec2 clips;
float clipping() { return contourCoverage() * clippedBy(clips.x, clips.y); }
`;
const LENS_VERTEX = GLASS_VERTEX.replace(VERTEX, DOWN);
const BACKDROP = `
uniform sampler2D source;
uniform float cropOffset;
uniform vec4 region; // first texel and size, of what the texture holds
vec4 backdrop(vec2 logical) {
    vec2 texel = clamp(logical * rotation.w / rotation.z - region.xy, vec2(.5), region.zw - .5);
    return textureLod(source, (texel + vec2(cropOffset, 0)) / vec2(textureSize(source, 0)), 0.);
}
`;
const LENS_FRAGMENT = FRAGMENT + COVERED + CLIPPED + GLASS_PARAMS + BACKDROP + optics();
const WALL_VERTEX = TILE_VERTEX.replace(VERTEX, DOWN);
const WALL_FRAGMENT = FRAGMENT + COVERED + CLIPPED + TILE_PARAMS + tiles();

const MASK_FRAGMENT = FRAGMENT + ATLAS + `
uniform sampler2D outerAtlas;
uniform vec4 mapping, turn;
uniform vec2 center;
uniform float height;
void main() {
    vec2 p = gl_FragCoord.xy;
    if (height > 0.) p.y = height - p.y;
    p -= center;
    vec2 local = vec2(dot(p, turn.xy), dot(p, vec2(-turn.y, turn.x)));
    float d = atlasField(outerAtlas, local * mapping.xy + mapping.zw).x * turn.z;
    result = vec4(clamp(.5 - d * turn.w, 0., 1.));
}
`;

// One program for the ordered marks of a material. Device-space write bounds
// are enforced by scissor, independently of the source crop.
const MATERIAL_FRAGMENT = FRAGMENT + COVERED + PAINT_FUNCTIONS + COMPOSITE + fields() + ATLAS +
    constants("S_", SURFACE_SLOT) + `
uniform int first, mark;
uniform bool separateLight;
uniform vec4 detail, ink;
uniform sampler2D outerAtlas, innerAtlas;
uniform vec4 localFit, innerUV;
uniform float reduction;
vec4 rotation, transform, refraction;
float reliefDepth, easePx;
` + BACKDROP + rim(true) + lightingLobe() + `
vec4 header(int slot) { return word(first + slot); }
vec2 localAt(vec2 p) { return p * localFit.xy + localFit.zw; }
vec3 outlineField(vec2 p, vec2 h, int geometry) {
    if (geometry == 2) {
        vec4 uv = header(S_uv);
        vec3 f = atlasField(outerAtlas, localAt(p) * uv.xy + uv.zw);
        f.x /= header(S_inner).y * localFit.x;
        return f;
    }
    if (geometry == 1) {
        // Solve for the closest point on the ellipse. The implicit gradient
        // alone is only accurate at the boundary, not across a deep bevel.
        bool swapAxes = h.y > h.x;
        vec2 r = max(swapAxes ? h.yx : h, 1e-5), a = abs(swapAxes ? p.yx : p);
        float diff = r.x*r.x - r.y*r.y;
        vec2 foot = vec2(r.x, 0);
        if (a.y > 1e-6) {
            float lo = r.y * a.y, hi = length(r * a);
            for (int i = 0; i < 18; ++i) {
                float t = .5 * (lo + hi);
                vec2 v = r * a / vec2(t + diff, t);
                if (dot(v, v) > 1.) lo = t;
                else hi = t;
            }
            foot = r * normalize(r * a / vec2(hi + diff, hi));
        } else if (diff > r.x * a.x) {
            float c = r.x * a.x / diff;
            foot = r * vec2(c, sqrt(max(1. - c*c, 0.)));
        }
        vec2 g = normalize(foot / (r * r));
        return vec3(dot(a - foot, g), (swapAxes ? g.yx : g) * (step(vec2(0), p) * 2. - 1.));
    }
    return fieldGrad(p, h, header(S_radii), header(S_exps));
}

// Both transmitted spill and internal focus gather light at the optical axis.
vec4 centerRay(vec4 a, vec4 b, vec2 center, bool spilling) {
    if (a.w == 1.) return vec4(b.xyz, 1);
    vec3 delta = a.xyz - vec3(center, 0);
    vec3 ray = delta * inversesqrt(max(dot(delta, delta), 1e-6));
    float gate = spilling || b.w > 0. ? falloff(length(delta.xy), b.w) : 1.;
    if (a.w == 2.) gate *= cone(a, b, ray);
    return vec4(ray, gate);
}
vec3 spill(int i, vec2 edge, vec2 o, float d, vec2 center) {
    vec4 a = word(i), b = word(i + 1), energy = word(i + 2), shape = word(i + 3);
    if (energy.w <= 0. || d > energy.w) return vec3(0);
    float fade = energy.w * shape.x, tail = d - (energy.w - fade);
    float weight = tail > 0. && fade > 1e-6 ? falloff(tail, fade) : 1.;
    vec3 L = b.xyz;
    float response = clamp(L.z + dot(o, L.xy), 0., 1.);
    if (a.w != 1.) {
        vec3 delta = a.xyz - vec3(edge, 0);
        float len2 = dot(delta, delta);
        L = delta * inversesqrt(max(len2, 1e-6));
        response = len2 < 1e-6 ? 1. : L.z * L.z;
        weight *= falloff(length(delta.xy), b.w);
        if (a.w == 2.) weight *= cone(a, b, L);
    }
    if (shape.w > .5) response = max(response, dot(normalize(vec3(o * shape.z, 1)), L));
    float transmit = max(-shape.w, shape.w - 1.);
    if (transmit > 0.) {
        vec4 ray = centerRay(a, b, center, true);
        float planar = length(ray.xy);
        float facing = max(-dot(o, ray.xy) / max(planar, 1e-6), 0.);
        float lobe = facing * facing * (1. - d / energy.w);
        response = mix(weight * response, ray.w * planar * lobe * lobe * lobe, transmit);
        weight = 1.;
    }
    if (weight * response <= 0.) return vec3(0);
    vec3 tint = vec3(1);
    if (shape.y > 0.) {
        ivec2 span = ivec2(word(i + 4).xy);
        vec4 pigment = painted(span.x, span.y, edge);
        if (pigment.a > 0.) tint = mix(tint, pigment.rgb / pigment.a, shape.y);
    }
    return energy.rgb * tint * (weight * response);
}

// Outside the projected bounds a finite plane means completely full or
// empty. Neither the capillary rise nor the AA footprint can bring it back.
float liquid_level(vec2 p, vec2 extent, vec2 n, float offset, float aa) {
    if (abs(offset) > dot(extent, abs(n))) {
        return sign(offset) * (max(extent.x, extent.y) + 2.0 * aa);
    }
    return (offset - dot(p, n)) / max(length(n), 1e-6);
}

vec2 liquid_ray(vec2 bend, float thickness, vec4 relief) {
    return bend * clamp(thickness / max(relief.z, 1e-6), 0.0, 1.0);
}

// The wall and both projected edges of the free surface refract independently.
// Keep derivatives outside divergent coverage and light branches.
struct LiquidSection {
    vec3 edge;
    float chord;
    float contact;
    float radius;
};
LiquidSection liquid_section(vec2 dist, float radius) {
    float v = clamp(1.0 + dist.x / radius, 0.0, 1.0);
    float chord = sqrt(1.0 - v * v);
    float contact = v * v * v * v;
    float level = dist.y - 0.15 * radius * contact;
    float span = 0.075 * radius * chord;
    return LiquidSection(vec3(dist.x, level - span, level + span), chord, contact, radius);
}

struct Liquid {
    vec3 transmission;
    vec3 focus;
    vec3 scatter;
    vec3 top;
    float band;
};
Liquid liquid_volume(LiquidSection section, vec3 width, vec2 up, vec2 outward,
                 vec3 logT, float path, float height, float aspect, float index) {
    vec3 edge = section.edge;
    vec3 cover = smoothstep(-width, width, -edge);
    float wet = cover.x * cover.y;
    if (wet <= 0.0 || path <= 0.0) {
        return Liquid(vec3(1.0), vec3(1.0), vec3(0.0), vec3(0.0), 0.0);
    }
    float band = max(cover.y - cover.z, 0.0);
    float lip = cover.z * smoothstep(-0.055 * section.radius - width.z, width.z, edge.z);
    // The projected chord is also the cosine at a circular inner wall.
    // Rays beyond the critical angle travel farther before escaping.
    float chord = section.chord;
    float critical = sqrt(1.0 - 1.0 / max(index * index, 1.0));
    float trapped = 1.0 - smoothstep(0.0, max(critical, 1e-4), chord);
    // The projected area scales with chord squared. Taper optical thickness
    // by the same aspect at the shoulder as we gain in the belly. The
    // geometric mean of shell and relief shares the Snell secant in path.
    float belly = chord * chord;
    float depth = path * height * mix(1.0 / aspect, aspect, belly * belly);
    float travel = depth * (1.0 + 2.3 * trapped * trapped + 0.55 * lip - 0.42 * band);
    vec3 t = exp(logT * travel);
    // Single scattering and internal focus escape from the midpoint of the
    // path. Only extinguished light can scatter, so clear media stay clear.
    vec3 escape = sqrt(t);
    vec3 scatter = wet * escape * (1.0 - t) * (1.0 - trapped);
    vec2 across = outward - up * dot(outward, up);
    float tilt = edge.z / max(edge.z - edge.y, width.z);
    vec3 top = normalize(vec3(up - 0.95 * section.contact * across, 0.45 + 1.65 * clamp(tilt, 0.0, 1.0)));
    return Liquid(mix(vec3(1.0), t, wet), mix(vec3(1.0), escape, wet), scatter, top, band * cover.x);
}

vec3 liquid_light(Liquid fluid, vec3 normal, vec3 light) {
    // At grazing incidence favor the forward lobe on the far shoulder.
    float forward = max(-dot(normal.xy, light.xy), 0.0);
    vec3 radiance = fluid.scatter * (0.06 + 0.88 * forward * forward);
    if (fluid.band > 0.0) {
        vec3 half_ray = light + vec3(0.0, 0.0, 1.0);
        vec3 half_dir = half_ray * inversesqrt(max(dot(half_ray, half_ray), 1e-6));
        float gloss = pow(max(dot(fluid.top, half_dir), 0.0), 48.0);
        float diffuse = max(dot(fluid.top, light), 0.0);
        radiance += fluid.band * (0.24 * diffuse * fluid.focus + vec3(0.55 * gloss));
    }
    return radiance;
}

vec3 transmission(vec4 ref, float path) {
    return exp(log(clamp(ref.rgb, 1e-6, 1.)) * (path / max(ref.a, 1e-6)));
}
float schlick(float n, float cosine) {
    float r = (n - 1.) / (n + 1.);
    return r*r + (1. - r*r) * pow(clamp(1. - cosine, 0., 1.), 5.);
}
void main() {
    vec4 outline = header(S_outline), rect = header(S_rect), atlas = header(S_inner);
    ivec4 spans = ivec4(header(S_lights)), paint = ivec4(header(S_paint));
    float clip = clippedBy(paint.z, paint.w) * contourCoverage();
    if (mark != 0 && clip <= 0.) discard;
    float aa = 1. / atlas.w;
    vec2 world = gl_FragCoord.xy * aa, h = .5 * rect.zw, center = rect.xy + h;
    float c = cos(outline.x), s = sin(outline.x);
    mat2 turn = mat2(c, s, -s, c);
    vec2 p = (world - center) * turn;
    int geometry = int(outline.y), flags = int(outline.z);
    vec3 field = outlineField(p, h, geometry);
    float d = field.x, faceWidth = (flags & 2) != 0 ? aa : .75 * aa;
    float face = geometry == 2 ? smoothstep(-faceWidth, faceWidth, -d) : clamp(.5 - d / aa, 0., 1.);
    vec2 n = field.yz;
    if (mark == 0 && geometry == 2 && (flags & 6) == 6 && abs(d) < 6.) {
        // Average the tangent slope across shallow contour joins.
        vec2 t = vec2(-n.y, n.x);
        float a = outlineField(p - 2. * t, h, geometry).x - d;
        float b = outlineField(p + 2. * t, h, geometry).x - d;
        float weight = (1. - smoothstep(.25, .5, max(abs(a), abs(b)))) * (1. - smoothstep(3., 6., abs(d)));
        n = normalize(n + t * (.25 * (b - a) * weight));
    }
    vec2 o = turn * n;
    if (mark == 1) {
        // A partially covered edge still sees the light underneath the face.
        if (d < -aa) discard;
        vec3 light = vec3(0);
        for (int j = 0; j < spans.w; ++j)
            light += spill(spans.z + j * ${SPILL_WORDS}, world - o * d, o, max(d, 0.), center);
        if (light == vec3(0)) discard;
        result = overDestination(vec4(light * clip, 0));
        return;
    }
    if (mark == 2) {
        float shifted = outlineField(p - detail.xy * turn, h, geometry).x;
        float shadow = 1. - smoothstep(0., max(detail.z, .001), shifted - detail.w);
        result = overDestination(premul(ink) * (clip * shadow * (1. - face)));
        return;
    }
    if (mark == 3) {
        vec2 q = abs(p) - h;
        int side = q.x > q.y ? (p.x < 0. ? 1 : 2) : (p.y < 0. ? 4 : 8);
        if (geometry == 0 && (int(detail.z) & side) == 0) discard;
        float band = abs(d - detail.y) - .5 * detail.x;
        vec4 stroke = painted(int(ink.x), int(ink.y), world);
        result = vec4(encode(stroke.rgb / max(stroke.a, 1e-6)) * stroke.a, stroke.a)
               * (clip * clamp(.5 - band / aa, 0., 1.));
        return;
    }
    // Only liquid needs derivatives of the neighboring uncovered fragments.
    if ((flags & 4) == 0 && clip * face <= 0.) discard;
    bool glass = (flags & 2) != 0;
    vec4 mat = header(S_material), gains = header(S_material + 1), aux = header(S_material + 2);
    vec4 g = header(S_glass), ray = header(S_glass + 1), disp = header(S_glass + 2);
    vec4 kernel = header(S_glass + 3), absorption = header(S_glass + 4);
    float bezel = mat.y;
    easePx = aux.y;
    reliefDepth = mat.z;
    if (glass && easePx > 0.) bezel = min(bezel, min(h.x, h.y));
    float bz = max(bezel, 1e-5), dx = min(.5 * aa / bz, 1.);
    float x = clamp(-d / bz, 0., 1.);
    if (glass) x = clamp((easePx > 0. ? length(vec2(d, easePx)) : -d) / bz, dx, 1.);
    vec2 hs = glass ? vec2(0) : profile(x, int(mat.x));
    float z = !glass && bezel > 0. ? reliefDepth * (hs.x - profile(0., int(mat.x)).x) : 0.;
    bool rim = bezel > 0. && d > -bezel && reliefDepth > 0.;
    refraction = vec4(bezel, ray.yz, mat.x);
    float slope = rim ? clamp((glass ? slopeAt(x, dx) : hs.y) * reliefDepth / bz, -256., 256.) : 0.;
    vec3 N = normalize(vec3(o * slope, 1));
    float r = max(-d, 0.), recess = max(-z, 0.);
    float ao = 1. - aux.x * recess / (r + recess + 1e-6);
    float caustic = 0.;
    if (glass && aux.z > 0. && (mat.x == 1. || mat.x == 4. || mat.x == 7.) && mat.y > 0. && mat.z > 0. && ray.y > 0.)
        caustic = aux.z * clamp(2. * (ray.z - 1.), 0., 1.);
    vec3 focus = vec3(0), through = vec3(1);
    vec4 pigment = paint.y > 0 ? painted(paint.x, paint.y, world) : vec4(0), color = pigment;
    vec2 bend = vec2(0);
    float path = max(mat.z, 1.);
    if (glass) {
        rotation = vec4(c, s, reduction, atlas.w);
        transform = vec4(max(g.z, .05), g.w, ray.x, kernel.y);
        vec2 base = center + (world - center - transform.yz) / transform.x;
        if (disp.x > 0. && disp.w > .5)
            base += (disp.w < 1.5 ? -o : o) * disp.x * pow(clamp(1. + d / max(disp.y, 1e-4), 0., 1.), max(disp.z, .01));
        bool splitKernel = kernel.x == 1. && (rim || mat.x == 0.);
        if (rim && ray.y > 0. && mat.x != 0.) {
            float t = abs(slope), a = t * inversesqrt(1. + t*t);
            float fade = smoothstep(0., aa, d + bezel);
            // Fade liquid by face coverage alone, without sweeping the ray back across the wall.
            if (easePx <= 0. && (flags & 4) == 0) fade *= smoothstep(0., aa, -d);
            float delta = (ray.z - 1.) * clamp(ray.w, 0., 1.) * .25;
            float travel = ray.y * sign(slope) * fade;
            bend = -o * travel * deflection(t, a, ray.z);
            if (splitKernel) color = vec4(0);
            else if (easePx > 0.) color = easedRim(base, o, d, bz, dx, fade, delta);
            else if (delta > 0.) color = rimSample(base, o, travel * vec3(deflection(t, a, ray.z - delta),
                deflection(t, a, ray.z), deflection(t, a, ray.z + delta)), delta);
            else color = backdrop(base + bend);
        } else if (!splitKernel) color = backdrop(base);
        if (splitKernel) {
            vec2 shift = vec2(-o.y, o.x) * kernel.y;
            vec4 red = backdrop(base + bend + shift), green = backdrop(base + bend), blue = backdrop(base + bend - shift);
            color = vec4(red.r, green.g, blue.b, max(red.a, max(green.a, blue.a)));
        }
        path = length(vec3(bend, ray.y));
        if (kernel.w < 1. || absorption.x < 1. || absorption.y < 1.)
            through = transmission(vec4(kernel.w, absorption.xyz), path);
        color.rgb *= through;
    }
    Liquid fluid;
    vec3 exit_light = vec3(color.a);
    float F = glass ? gains.w * schlick(ray.z, N.z) : 0.;
    if ((flags & 4) != 0) {
        vec4 plane = header(S_medium);
        float thickness = glass ? ray.y : path;
        vec2 offset = liquid_ray(bend * turn, thickness, mat);
        vec2 at = p + offset, local = localAt(at);
        float wall = atlas.x >= 0. ? atlasField(innerAtlas, local * innerUV.xy + innerUV.zw).x / (atlas.z * localFit.x)
                                   : outlineField(at, h, geometry).x + plane.x;
        float plane_offset = (plane.w - dot(localFit.zw, plane.yz)) / localFit.x;
        float level = liquid_level(at, h, plane.yz, plane_offset, aa);
        float radius = min(h.x, h.y);
        LiquidSection section = liquid_section(vec2(wall, level), max(mat.y > 0. ? min(radius, mat.y) : radius, aa));
        vec3 width = max(vec3(.75 * aa), fwidth(section.edge));
        float height = 1., aspect = 1.;
        if ((mat.x == 1. || mat.x == 4. || mat.x == 7.) && mat.y > 0. && mat.z > 0.) {
            height = profile(min(x + .5 * length(offset) / mat.y, 1.), int(mat.x)).x;
            aspect = sqrt(max(mat.z / max(thickness, 1e-6), 1.));
        }
        vec4 ref = header(S_medium + 1);
        vec3 logT = log(clamp(ref.rgb, 1e-6, 1.)) / max(ref.a, 1e-6);
        fluid = liquid_volume(section, width, -turn * unit2(plane.yz), o, logT, path, height, aspect, glass ? ray.z : 1.5);
        color.rgb *= fluid.transmission;
        exit_light *= through * (1. - F);
        through *= fluid.focus;
    }
    if (clip * face <= 0.) discard;
    vec3 diffuse = vec3(0), shine = vec3(0), internal = vec3(0);
    for (int j = 0; j < spans.y; ++j) {
        int i = spans.x + j * ${LIGHT_WORDS};
        vec4 a = word(i), b = word(i + 1), energy = word(i + 2), shape = word(i + 3);
        vec3 L = b.xyz;
        float att = 1.;
        if (a.w != 1.) {
            vec3 delta = a.xyz - vec3(world, 0);
            L = delta * inversesqrt(max(dot(delta, delta), 1e-6));
            if (a.w == 2.) att *= cone(a, b, L);
            if (b.w > 0.) att *= falloff(length(delta.xy), b.w);
        }
        float edge = dot(o, L.xy);
        if (!glass && recess > 0. && edge > 0.) {
            float soft = aa + shape.x * r;
            att *= mix(1., smoothstep(-soft, soft, r * L.z - recess * edge), aux.x);
        }
        if (caustic > 0.) {
            vec4 sourceRay = centerRay(a, b, center, false);
            vec2 axis = sourceRay.xy * turn;
            float extent = length(axis) / max(length(axis / h), 1e-6);
            vec2 offset = p + axis * (extent * min(1.08 / ray.z, .82));
            float width = .21 + .24 * abs(shape.x);
            vec2 q = offset / max(width * min(h.x, h.y), 1e-5);
            float lobe = exp(-.5 * dot(q, q)) * (.21 / width) * (.21 / width);
            focus += energy.rgb * (sourceRay.w * lobe);
        }
        vec3 E = energy.rgb * att;
        if (!glass) diffuse += E * max(dot(N, L), 0.);
        shine += E * highlight(L, o, slope, glass ? smoothstep(.8, 1., x) : 0., glass ? energy.w : -1., shape, mat.w);
        if ((flags & 4) != 0) internal += E * liquid_light(fluid, N, L);
    }
    if (glass) {
        // Only scene lights reflect. Keep the transmitted image on its refracted ray.
        color.rgb += gains.z * shine * (1. - gains.w + F) + exit_light * internal;
        if (caustic > 0.)
            color.rgb += max(color.aaa - color.rgb, 0.) * through * (1. - F) * (1. - exp(-caustic * focus));
        color = pigment + color * (1. - pigment.a);
    } else if ((flags & 1) != 0) {
        color.rgb *= gains.x * ao + gains.y * diffuse;
        color.rgb += color.a * (gains.z * shine * mix(1., schlick(1.5, N.z), gains.w) + internal);
    }
    if (lighting) result = vec4(max(color.rgb - color.a, 0.), color.a) * (clip * face);
    else {
        if (separateLight) color.rgb = min(color.rgb, color.a);
        result = displayColor(color) * (clip * face);
    }
}
`;

const zero = [0, 0, 0, 0];
const capabilities = Object.freeze({ surfaces: true, contours: true, lightSpill: true, quadBatches: true, easedRim: true });

// Everything made in one context generation. This also covers partial
// initialization if a later compile, link or probe fails.
function createObjects(gl) {
    const resources = new Map();
    function make(type) {
        const object = gl["create" + type]();
        if (!object) throw new Error("Cannot allocate WebGL " + type);
        resources.set(object, type);
        return object;
    }
    function drop(object) {
        const type = resources.get(object);
        if (!type) return;
        resources.delete(object);
        gl["delete" + type](object);
    }
    function dispose() {
        gl.useProgram(null);
        gl.bindVertexArray(null);
        for (const object of resources.keys()) drop(object);
    }
    function uniformsOf(p) {
        const uniforms = {};
        for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i--;) {
            const { name } = gl.getActiveUniform(p, i);
            uniforms[name.replace(/\[0\]$/, "")] = gl.getUniformLocation(p, name);
        }
        return uniforms;
    }

    function instances(stride) {
        const vao = make("VertexArray"), buffer = make("Buffer");
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        for (let i = 0; i < 4; i++) {
            gl.enableVertexAttribArray(i);
            gl.vertexAttribPointer(i, 4, gl.FLOAT, false, stride * 4, 16 * i);
            gl.vertexAttribDivisor(i, 1);
        }
        return { vao, buffer };
    }

    const batches = new Map();
    function releaseQuadBatch(id) {
        const batch = batches.get(id);
        if (!batch) return;
        drop(batch.vao);
        drop(batch.buffer);
        batches.delete(id);
    }
    function uploadQuadBatch(id, revision, data, count) {
        if (batches.get(id)?.revision === revision) return;
        if (data.length !== count * QUAD_FLOATS) throw new RangeError("Invalid Mosaic quad count");
        releaseQuadBatch(id);
        const batch = instances(QUAD_FLOATS);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        batches.set(id, { ...batch, revision, count });
    }

    /** Draws the shadows, faces and halos of a batch with the program of `u`. */
    function drawTiles(u, batch, cmd, width, height, dpr) {
        gl.uniform4fv(u.bounds, cmd.bounds);
        gl.uniform1f(u.dpr, dpr);
        gl.uniform1f(u.bloom, cmd.bloom);
        gl.uniform2f(u.viewport, width, height);
        gl.uniform2fv(u.origin, cmd.origin);
        gl.uniform2fv(u.shadowOffset, cmd.shadowOffset);
        gl.uniform3f(u.light, ...cmd.lightPos, Math.max(cmd.lightHeight, 1));
        gl.uniform4fv(u.lightColor, cmd.lightColor);
        gl.uniform1f(u.ambient, cmd.ambient);
        gl.uniform1f(u.bevel, cmd.bevel);
        gl.uniform1f(u.gloss, Math.min(1, Math.max(0, cmd.gloss)));
        gl.uniform1f(u.time, cmd.time);
        gl.uniform1f(u.progress, cmd.progress);
        gl.bindVertexArray(batch.vao);
        gl.enable(gl.BLEND);
        function draw(pass) {
            gl.uniform1i(u.pass, pass);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
        }
        if (cmd.shadowOffset[0] || cmd.shadowOffset[1]) draw(0);
        draw(1);
        if (cmd.bloom > 0) draw(2);
    }
    return { make, drop, dispose, uniformsOf, instances, batches, releaseQuadBatch, uploadQuadBatch, drawTiles };
}

function createDevice(gl, canvas) {
    const objects = createObjects(gl), { make, drop, dispose, uniformsOf, instances, batches, uploadQuadBatch, releaseQuadBatch } = objects;

    function program(vertex, fragment) {
        const p = make("Program");
        for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
            const shader = gl.createShader(type);
            if (!shader) throw new Error("Cannot allocate WebGL shader");
            try {
                gl.shaderSource(shader, source);
                gl.compileShader(shader);
                if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
                gl.attachShader(p, shader);
            } finally { gl.deleteShader(shader); }
        }
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        gl.validateProgram(p);
        if (!gl.getProgramParameter(p, gl.VALIDATE_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        const uniforms = uniformsOf(p);
        return () => { gl.useProgram(p); return uniforms; };
    }

    function texture() {
        const t = make("Texture");
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        return t;
    }

    // Half floats are filterable in WebGL2 as it is, and enough to blur in.
    let useFloat = Boolean(gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float"));
    function target(previous, w, h, probe = false) {
        if (previous?.w === w && previous.h === h) return previous;
        if (previous) { drop(previous.texture); drop(previous.fbo); }
        const t = texture(), fbo = make("Framebuffer");
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        function allocate(format, type) {
            gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, gl.RGBA, type, null);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
            return !probe || gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        }
        if (useFloat && !allocate(gl.RGBA16F, gl.HALF_FLOAT)) useFloat = false;
        if (!useFloat && !allocate(gl.RGBA8, gl.UNSIGNED_BYTE)) throw new Error("Incomplete Mosaic framebuffer");
        return { texture: t, fbo, w, h };
    }

    function bind(dest) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, dest?.fbo ?? null);
        gl.viewport(0, 0, dest?.w ?? canvas.width, dest?.h ?? canvas.height);
        gl.disable(gl.BLEND);
        gl.bindVertexArray(null);
    }
    function clear(dest) {
        bind(dest);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
    }
    function filter(dest, input) {
        bind(dest);
        gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
        gl.bindTexture(gl.TEXTURE_2D, input);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    let box, reduce, blur, glass, tile, boxes, snapshot;
    let ping, pong, uploaded, blurred;
    try {
        box = program(BOX_VERTEX, BOX_FRAGMENT);
        reduce = program(FULLSCREEN, REDUCE);
        blur = program(FULLSCREEN, BLUR);
        glass = program(GLASS_VERTEX, GLASS_FRAGMENT);
        tile = program(TILE_VERTEX, TILE_FRAGMENT);
        boxes = instances(BOX_FLOATS);
        snapshot = texture();
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.DITHER);
        // Probe the same attachment format and readback path used for rendering.
        ping = target(null, 1, 1, true);
        clear(ping);
        clear();
        gl.clearColor(1, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const pixel = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        clear();
        if (gl.getError() !== gl.NO_ERROR || pixel[0] !== 255 || pixel[3] !== 255)
            throw new Error("Mosaic WebGL2 smoke test failed");
    } catch (error) {
        dispose();
        throw error;
    }

    function paintBoxes(data, width, height) {
        gl.enable(gl.BLEND);
        gl.uniform2f(box().viewport, width, height);
        gl.bindVertexArray(boxes.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, boxes.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, data.length / BOX_FLOATS);
    }

    function drawBoxes(data, width, height) {
        clear();
        paintBoxes(data, width, height);
    }

    function drawQuadBatch(cmd, width, height, dpr) {
        clear();
        const batch = batches.get(cmd.id);
        if (!batch || batch.revision !== cmd.revision) return;
        const [x, y, w, h] = cmd.bounds;
        const left = Math.max(0, Math.floor(x * dpr)), top = Math.max(0, Math.floor(y * dpr));
        const right = Math.min(canvas.width, Math.ceil((x + w) * dpr));
        const bottom = Math.min(canvas.height, Math.ceil((y + h) * dpr));
        if (right <= left || bottom <= top) return;
        const [r, g, b, a] = cmd.groutColor;
        if (a > 0) {
            const ground = new Float32Array(BOX_FLOATS);
            ground.set([x, y, w, h, encode(r), encode(g), encode(b), a]);
            paintBoxes(ground, width, height);
        }
        if (!batch.count) return;
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(left, canvas.height - bottom, right - left, bottom - top);
        objects.drawTiles(tile(), batch, cmd, width, height, dpr);
        gl.disable(gl.SCISSOR_TEST);
    }

    function upload(source, x, y, w, h, stamp) {
        if (stamp != null && uploaded?.stamp === stamp && uploaded.source === source &&
            uploaded.x === x && uploaded.y === y && uploaded.w === w && uploaded.h === h) return;
        gl.bindTexture(gl.TEXTURE_2D, snapshot);
        if (uploaded?.w !== w || uploaded.h !== h)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        // WebGL2's TexImageSource subrectangle is in top-left source pixels.
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
        try {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, source);
        } finally {
            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        }
        uploaded = { source, stamp, x, y, w, h };
        blurred = null;
    }

    function drawBackdrop(cmd, source, cropRect, width, height, dpr) {
        const { x: left = 0, y: top = 0, width: cw = source.width, height: ch = source.height, stamp } = cropRect ?? {};
        const x = Math.max(0, Math.floor(left)), y = Math.max(0, Math.floor(top));
        const w = Math.min(source.width, Math.ceil(left + cw)) - x;
        const h = Math.min(source.height, Math.ceil(top + ch)) - y;
        if (w <= 0 || h <= 0) return clear();
        upload(source, x, y, w, h, stamp);
        const { reduction, sigma } = blurLevel(cmd.sigma * dpr);
        // Anchor reduction blocks in source space as the crop moves. Clamp
        // partial blocks to the crop without reading neighboring pixels.
        const dx = x % reduction, dy = y % reduction;
        if (sigma && (blurred?.sigma !== sigma || blurred.reduction !== reduction)) {
            ping = target(ping, Math.ceil((w + dx) / reduction), Math.ceil((h + dy) / reduction));
            pong = target(pong, ping.w, ping.h);
            const block = reduce();
            gl.uniform1i(block.blockSize, reduction);
            gl.uniform2i(block.inset, dx, dy);
            filter(ping, snapshot);
            const u = blur();
            gl.uniform1f(u.sigma, sigma);
            gl.uniform2i(u.axis, 1, 0);
            filter(pong, ping.texture);
            gl.uniform2i(u.axis, 0, 1);
            filter(ping, pong.texture);
            blurred = { sigma, reduction };
        }
        clear();
        const u = glass();
        gl.uniform4fv(u.params, packBackdrop(cmd, width, height, dpr));
        gl.uniform2f(u.crop, x - dx, y - dy);
        gl.uniform1f(u.easePx, cmd.easePx ?? 0);
        gl.uniform1i(u.blurred, sigma ? 1 : 0);
        gl.bindTexture(gl.TEXTURE_2D, sigma ? ping.texture : snapshot);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // Only the ABI 6 entry points need the resident engine on a scratch canvas.
    let engine;
    const resident = () => engine ??= createEngine(gl, true);
    function clipped(draw) {
        return (...args) => {
            gl.activeTexture(gl.TEXTURE0);
            draw(...args);
            engine?.clipBlit(args.at(-1), canvas.height);
        };
    }
    return {
        drawBoxes: clipped(drawBoxes), drawBackdrop: clipped(drawBackdrop), drawQuadBatch: clipped(drawQuadBatch),
        uploadQuadBatch, releaseQuadBatch,
        uploadContour: (...args) => resident().uploadContour(...args),
        releaseContour: id => engine?.releaseContour(id),
        pushContourClip: cmd => resident().pushContourClip(cmd),
        popClip: () => engine?.popClip(),
        drawSurface: (...args) => resident().drawSurface(...args),
        dispose() { engine?.dispose(); dispose(); },
    };
}

/** Accept the host's (scratchCanvas, onLost) or create a private canvas for standalone draws. */
export async function initWebGl(opts = {}, onLost = opts.onLost) {
    let canvas, gl, device;
    function initialize() {
        try {
            device = createDevice(gl, canvas);
        } catch (error) {
            opts.onError?.(error);
            device = null;
        }
    }
    try {
        canvas = opts.getContext ? opts : opts.canvas ?? document.createElement("canvas");
        gl = canvas.getContext("webgl2", {
            alpha: true, premultipliedAlpha: true, antialias: false,
            depth: false, stencil: false, preserveDrawingBuffer: false,
        });
    } catch { return null; }
    if (!gl) return null;
    initialize();
    if (!device) return null;

    let disposed = false;
    function lost(event) {
        event.preventDefault();
        device = null;
        onLost?.();
    }
    function restored() {
        // The host normally replaces the backend and replays its live batches.
        // Standalone users may also keep the canvas and re-upload on restoration.
        if (!disposed) initialize();
    }
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    return {
        canvas, kind: "webgl2",
        capabilities,
        isLost() { return !device || gl.isContextLost(); },
        resize(w, h, dpr) {
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
        },
        drawBoxes(data, w, h, dpr) { device?.drawBoxes(data, w, h, dpr); },
        drawBackdrop(cmd, source, crop, w, h, dpr) { device?.drawBackdrop(cmd, source, crop, w, h, dpr); },
        uploadQuadBatch(id, revision, data, count) { device?.uploadQuadBatch(id, revision, data, count); },
        drawQuadBatch(cmd, w, h, dpr) { device?.drawQuadBatch(cmd, w, h, dpr); },
        releaseQuadBatch(id) { device?.releaseQuadBatch(id); },
        uploadContour(...args) { return device?.uploadContour(...args); },
        releaseContour(id) { device?.releaseContour(id); },
        pushContourClip(cmd) { device?.pushContourClip(cmd); },
        popClip() { device?.popClip(); },
        drawSurface(...args) { device?.drawSurface(...args); },
        dispose() {
            if (disposed) return;
            disposed = true;
            canvas.removeEventListener("webglcontextlost", lost);
            canvas.removeEventListener("webglcontextrestored", restored);
            device?.dispose();
            device = null;
        },
    };
}

// The resident planner already supplies these bounds. Keep standalone
// surface draws and their destination copies local to the same marks.
function materialBounds(cmd, width, height, dpr) {
    const [x, y, w, h] = cmd.rect, angle = cmd.rotation ?? 0;
    const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
    let pad = 0;
    for (const { slots } of cmd.spills ?? []) pad = Math.max(pad, slots[11]);
    for (const { width, offset } of cmd.strokes ?? []) pad = Math.max(pad, offset + width / 2);
    for (const { props: [dx, dy, blur, spread] } of cmd.shadows ?? [])
        pad = Math.max(pad, Math.max(Math.abs(dx), Math.abs(dy)) + blur + spread);
    const hx = (c * w + s * h) / 2 + pad, hy = (s * w + c * h) / 2 + pad;
    const left = Math.max(0, Math.floor((x + w / 2 - hx) * dpr) - 1);
    const top = Math.max(0, Math.floor((y + h / 2 - hy) * dpr) - 1);
    const right = Math.min(width, Math.ceil((x + w / 2 + hx) * dpr) + 1);
    const bottom = Math.min(height, Math.ceil((y + h / 2 + hy) * dpr) + 1);
    return left < right && top < bottom ? [left, top, right, bottom] : null;
}

// Bytes per pixel of the formats that surfaces have.
const SIZES = { R8: 1, RGBA8: 4, SRGB8_ALPHA8: 4, RGBA16F: 8 };

/** Resident engine in a context that nothing else uses. Throws if the context cannot do it. */
function createEngine(gl, blitting = false) {
    const objects = createObjects(gl), { make, drop, dispose, uniformsOf, batches } = objects;
    const stats = { framebufferChecks: 0, surfaceBytes: 0 };
    let frameNumber = 0;
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) ?? PAGE_WIDTH;

    // ---- programs ----

    // Browsers compile side by side as long as nobody asks how it went.
    function start(vertex, fragment) {
        const p = make("Program"), shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, source]) => {
            const shader = gl.createShader(type);
            if (!shader) throw new Error("Cannot allocate WebGL shader");
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            gl.attachShader(p, shader);
            return shader;
        });
        gl.linkProgram(p);
        return { p, shaders };
    }
    const UNITS = ["source", "store", ...SLOTS.map(i => `page${i}`), "picture",
        "outerAtlas", "innerAtlas", "destination", "clipMask", "glow"];
    function finish({ p, shaders }) {
        const linked = gl.getProgramParameter(p, gl.LINK_STATUS);
        const why = linked ? "" : [gl.getProgramInfoLog(p), ...shaders.map(shader => gl.getShaderInfoLog(shader))].filter(Boolean).join("\n");
        for (const shader of shaders) gl.deleteShader(shader);
        if (!linked) throw new Error(why || "Cannot link a Mosaic program");
        const uniforms = uniformsOf(p);
        gl.useProgram(p);
        UNITS.forEach((name, unit) => { if (uniforms[name]) gl.uniform1i(uniforms[name], unit); });
        return () => { gl.useProgram(p); return uniforms; };
    }

    // ---- textures and surfaces ----

    const unit = name => gl.activeTexture(gl.TEXTURE0 + UNITS.indexOf(name));
    function bind(name, texture) {
        unit(name);
        gl.bindTexture(gl.TEXTURE_2D, texture);
    }
    function texture(format, width, height, filter = gl.LINEAR) {
        const t = make("Texture");
        bind("source", t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl[format], width, height);
        return t;
    }
    const complete = new Map();
    /** A texture to draw to, or null if this format is not one for that. Asks once for each format. */
    function surface(format, width, height) {
        if (complete.get(format) === false) return null;
        const made = { format, width, height, texture: texture(format, width, height), fbo: make("Framebuffer") };
        gl.bindFramebuffer(gl.FRAMEBUFFER, made.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, made.texture, 0);
        if (!complete.has(format)) {
            stats.framebufferChecks++;
            complete.set(format, gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE);
            if (!complete.get(format)) {
                discard(made);
                return null;
            }
        }
        stats.surfaceBytes += width * height * (SIZES[format] ?? 0);
        return made;
    }
    function discard(old) {
        if (complete.get(old.format)) stats.surfaceBytes -= old.width * old.height * (SIZES[old.format] ?? 0);
        drop(old.texture);
        drop(old.fbo);
    }

    const pool = new SurfacePool(surface, discard);

    /** Draws on `width` by `height` pixels of a surface. What it had there does not matter if it is `fresh`. */
    function onto({ fbo }, width, height, fresh) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, width, height);
        if (fresh) gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
    }

    const [item, paint, lens, wall, look, shrink, soften, stamper] = begin();
    function begin() {
        try {
            const programs = [
                !blitting && [ITEM_VERTEX, ITEM_FRAGMENT], !blitting && [ITEM_VERTEX, PAINT_FRAGMENT],
                !blitting && [LENS_VERTEX, LENS_FRAGMENT], !blitting && [WALL_VERTEX, WALL_FRAGMENT],
                [FULLSCREEN, LOOK_FRAGMENT], [FULLSCREEN, SHRINK_FRAGMENT], [FULLSCREEN, SOFTEN_FRAGMENT],
                !blitting && [FULLSCREEN, STAMP_FRAGMENT],
            ].map(sources => sources && start(...sources)).map(job => job && finish(job));
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.disable(gl.DITHER);
            if (maxTextureSize < PAGE_WIDTH) throw new Error("Mosaic needs larger WebGL textures");
            // Either extension makes half floats drawable. Without them blurs lose a little in the dark.
            if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) complete.set("RGBA16F", false);
            for (const format of ["RGBA8", "SRGB8_ALPHA8", "R8", "RGBA16F"]) {
                const probe = surface(format, 1, 1);
                if (probe) discard(probe);
                else if (format !== "RGBA16F") throw new Error(`Cannot draw to ${format} in WebGL`);
            }
            if (gl.getError() !== gl.NO_ERROR) throw new Error("Mosaic WebGL2 setup failed");
            return programs;
        } catch (error) {
            dispose();
            throw error;
        }
    }
    const linearFormat = complete.get("RGBA16F") ? "RGBA16F" : "SRGB8_ALPHA8";

    // ---- sprites ----

    let sheet = null;
    const nothing = texture("RGBA8", 1, 1), plain = make("VertexArray");
    const createPage = color => surface(color ? "RGBA8" : "R8", ...pageSize(color));
    function stamp(source, width, height, moves) {
        gl.bindVertexArray(plain);
        gl.disable(gl.BLEND);
        sheet ??= texture("RGBA8", SCRATCH_WIDTH, SCRATCH_HEIGHT, gl.NEAREST);
        bind("source", sheet);
        // What is premultiplied on the canvas stays exactly as it is.
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, source);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        const u = stamper();
        let page = null;
        for (const move of moves) {
            if (move.page !== page) {
                page = move.page;
                gl.bindFramebuffer(gl.FRAMEBUFFER, page.fbo);
                gl.uniform1i(u.colored, +page.color);
            }
            gl.viewport(move.x, move.y, move.width, move.height);
            gl.uniform2i(u.origin, move.from[0] - move.x, move.from[1] - move.y);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
    }
    function createPicture(width, height, bytes) {
        const t = texture("RGBA8", width, height);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        return { texture: t };
    }

    // Retain only GPU data and small owned metadata. The bytes may be a
    // borrowed view of the WASM heap and expire immediately after upload.
    const contours = new Map(), clipStack = [];
    let material, mask, presentLight, row;
    function releaseContour(id) {
        const old = contours.get(id);
        if (!old) return;
        drop(old.texture);
        contours.delete(id);
    }
    function uploadContour(id, revision, data, width, height, viewBox, meta = {}) {
        if (!ArrayBuffer.isView(data)) {
            meta = data.atlas ?? data;
            viewBox = data.viewBox ?? meta.viewBox;
            ({ width, height, rgba: data } = meta);
        }
        const scale = meta.scale ?? 1;
        const old = contours.get(id);
        if (old?.revision === revision && old.scale === scale && old.width === width && old.height === height) return old;
        releaseContour(id);
        if (!(scale > 0 && width > 0 && height > 0 && width <= maxTextureSize && height <= maxTextureSize && data?.byteLength === width * height * 4))
            throw new RangeError("Invalid Mosaic contour atlas");
        const box = viewBox ?? [0, 0, width / scale, height / scale];
        const [x, y, w, h] = box;
        const [ox, oy] = meta.origin ?? [x - (width - Math.ceil(w * scale)) * .5 / scale,
            y - (height - Math.ceil(h * scale)) * .5 / scale];
        const t = texture("RGBA8", width, height, gl.NEAREST);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
        const atlas = { id, revision, texture: t, width, height, scale, viewBox: [...box],
            uv: [scale / width, scale / height, -ox * scale / width, -oy * scale / height] };
        contours.set(id, atlas);
        return atlas;
    }
    function lookup(ref) {
        const atlas = ref && contours.get(ref.id);
        return atlas && atlas.revision === ref.revision ? atlas : null;
    }
    function fit(rect, atlas) {
        const [, , w, h] = rect;
        if (!atlas) return [1, 1, w / 2, h / 2];
        const [x, y, vw, vh] = atlas.viewBox, inverse = Math.max(vw / w, vh / h);
        return [inverse, inverse, x + vw / 2, y + vh / 2];
    }
    function pushContourClip(cmd) { clipStack.push(cmd); }
    function popClip() { clipStack.pop(); }

    // Multiply the whole stack into one mask. Nesting doesn't cost sampler
    // slots or depend on a stencil attachment. For legacy scratch draws
    // multiply the canvas directly, with its bottom-up framebuffer.
    function drawClips(stack, dpr, height) {
        mask ??= finish(start(FULLSCREEN, MASK_FRAGMENT));
        const u = mask();
        gl.bindVertexArray(plain);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ZERO, gl.SRC_ALPHA);
        gl.uniform1f(u.height, height);
        for (const cmd of stack) {
            const atlas = lookup(cmd.contour ?? cmd);
            if (!atlas) {
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                break;
            }
            const [x, y, w, h] = cmd.rect, angle = cmd.rotation ?? 0;
            const [inverse, , cx, cy] = fit(cmd.rect, atlas), [sx, sy, tx, ty] = atlas.uv;
            gl.uniform2f(u.center, (x + .5 * w) * dpr, (y + .5 * h) * dpr);
            gl.uniform4f(u.turn, Math.cos(angle), Math.sin(angle), dpr / (inverse * atlas.scale), cmd.inverted ? -1 : 1);
            gl.uniform4f(u.mapping, sx * inverse / dpr, sy * inverse / dpr, tx + cx * sx, ty + cy * sy);
            bind("outerAtlas", atlas.texture);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        unit("source");
    }
    function clipBlit(dpr, height) {
        if (clipStack.length) drawClips(clipStack, dpr, height);
    }

    // An immutable destination crop is separate from the optical snapshot,
    // which may be older (Behind) or from another layer (Foreground).
    function saveDestination(u, target, frame, [left, top, right, bottom]) {
        const saved = pool.borrow("RGBA8", right - left, bottom - top);
        onto(target, frame.width, frame.height, false);
        bind("source", nothing);
        bind("destination", saved.texture);
        gl.uniform2i(u.destOrigin, left, top);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, left, top, right - left, bottom - top);
        gl.disable(gl.BLEND);
        return saved;
    }
    function finishComposite(saved) {
        bind("destination", nothing);
        gl.enable(gl.BLEND);
        pool.give(saved);
    }
    function drawMaterial(draw, frame, target, masked, lighting) {
        const { words } = frame, { first, record, snap } = draw;
        const at = slot => (first + SURFACE_SLOT[slot]) * 4;
        const rect = words.subarray(at("rect"), at("rect") + 4);
        const outer = lookup(record?.contour ?? draw.pages?.[words[at("outline") + 3]]);
        const inner = lookup(record?.medium?.inner ?? draw.pages?.[words[at("inner")]]);
        if ((words[at("outline") + 1] === 2 && !outer) || ((record?.medium?.inner || words[at("inner")] >= 0) && !inner)) return;
        material ??= finish(start(FULLSCREEN, MATERIAL_FRAGMENT));
        const u = material();
        gl.uniform1i(u.first, first);
        gl.uniform1i(u.masked, +masked);
        gl.uniform1i(u.lighting, +lighting);
        gl.uniform1i(u.separateLight, +Boolean(target.glow));
        gl.uniform4fv(u.localFit, fit(rect, outer));
        gl.uniform4fv(u.innerUV, inner?.uv ?? zero);
        gl.uniform4fv(u.region, snap?.region ?? zero);
        gl.uniform1f(u.cropOffset, snap?.offset ?? 0);
        gl.uniform1f(u.reduction, snap?.reduction ?? 1);

        bind("outerAtlas", outer?.texture ?? nothing);
        bind("innerAtlas", inner?.texture ?? nothing);
        gl.bindVertexArray(plain);
        function mark(kind, detail = zero, ink = zero) {
            // Faces add their excess light. Shadows and strokes only occlude.
            if (lighting) gl.blendFunc(kind < 2 ? gl.ONE : gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
            gl.uniform1i(u.mark, kind);
            gl.uniform4fv(u.detail, detail);
            gl.uniform4fv(u.ink, ink);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        function composite(kind, detail, ink) {
            const saved = !lighting && saveDestination(u, target, frame, draw.area);
            mark(kind, detail, ink);
            if (saved) finishComposite(saved);
        }
        if (words[at("lights") + 3] > 0 && (lighting || !target.glow)) composite(1);
        for (const { props, color } of draw.shadows ?? []) composite(2, props, color);
        bind("source", snap?.surface?.texture ?? nothing);
        const flags = words[at("outline") + 2];
        if ((flags || words[at("paint") + 1]) && (snap || !(flags & 2))) mark(0);
        for (const { detail, ink } of draw.strokes ?? []) mark(3, detail, ink);
    }

    // The synchronous blitter uses the same frame store, shaders and pool
    // as render(). Pack a decoded record only when no planner did it for us.
    let scratchWords = new Float32Array(512);
    function drawSurface(cmd, source, crop, w, h, dpr) {
        // Accept both (cmd, canvas, crop, w, h, dpr) and the bundled source.
        if (typeof crop === "number") {
            dpr = h; h = w; w = crop;
            crop = source?.cropRect ?? source?.crop;
            source = source?.sourceCanvas ?? source?.source ?? source?.canvas ?? source;
        }
        const width = Math.round(w * dpr), height = Math.round(h * dpr);
        const outer = lookup(cmd.contour), inner = lookup(cmd.medium?.inner);
        const lights = cmd.lights ?? [], spills = cmd.spills ?? [];
        const direct = SURFACE_WORDS, emit = direct + lights.length * LIGHT_WORDS;
        let size = 0;
        const room = n => {
            const at = size;
            size += n;
            if (size > scratchWords.length) {
                const next = new Float32Array(2 ** Math.ceil(Math.log2(size)));
                next.set(scratchWords);
                scratchWords = next;
            }
            return { out: scratchWords, at };
        };
        const brush = paint => {
            if (!paint) return [0, 0];
            const start = size / 4;
            return [start, packPaint(paint, cmd.rect, room).ops.length];
        };
        room(4 * (emit + spills.length * SPILL_WORDS));
        const paint = brush(cmd.fill);
        lights.forEach((v, j) => scratchWords.set(v, (direct + j * LIGHT_WORDS) * 4));
        spills.forEach(({ slots, paint }, j) => {
            const span = brush(paint);
            scratchWords.set([...slots, ...span, 0, 0], (emit + j * SPILL_WORDS) * 4);
        });
        const strokes = (cmd.strokes ?? []).map(s => ({ detail: [s.width, s.offset, s.edges, 0], ink: [...brush(s.paint), 0, 0] }));
        let snap = null, input = null;
        if (cmd.glass && source) {
            const x = Math.max(0, Math.floor(crop?.x ?? 0)), y = Math.max(0, Math.floor(crop?.y ?? 0));
            const cw = Math.min(source.width - x, Math.ceil(crop?.width ?? source.width));
            const ch = Math.min(source.height - y, Math.ceil(crop?.height ?? source.height));
            if (cw > 0 && ch > 0) {
                input = pool.borrow("RGBA8", cw, ch);
                bind("source", input.texture);
                gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
                gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
                try {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, source);
                } finally {
                    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
                    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
                    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                }
                snap = { x, y, width: cw, height: ch, input, ...blurLevel(cmd.glass.sigma * dpr) };
            }
        }
        const area = materialBounds(cmd, width, height, dpr);
        packSurface(scratchWords, 0, cmd, { write: area, read: snap && [snap.x, snap.y, snap.x + snap.width, snap.y + snap.height],
            uv: outer?.uv, page: outer ? 0 : -1, scale: outer?.scale, innerPage: inner ? 1 : -1, innerScale: inner?.scale,
            lights: [direct, lights.length, emit, spills.length], paint, dpr });
        const draw = { kind: SURFACE, first: 0, area, record: cmd, snap, shadows: cmd.shadows, strokes };
        render({ width, height, dpr, words: scratchWords, wordCount: size / 4, itemCount: 0,
            passes: [{ clear: zero, snaps: snap ? [snap] : [], draws: area ? [draw] : [] }] });
        pool.give(input);
        unit("source");
    }

    // ---- frames ----

    // Three stores in turn, so that none is written while the GPU reads it.
    const stores = [];
    function put(array, count, row) {
        const full = Math.floor(count / STORE_WIDTH), rest = count % STORE_WIDTH;
        if (full) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, STORE_WIDTH, full, gl.RGBA, gl.FLOAT, array, 0);
        if (rest) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row + full, rest, 1, gl.RGBA, gl.FLOAT, array, 4 * full * STORE_WIDTH);
    }
    /** Uploads the words and items of a frame, and returns the word that the items start with. */
    function store({ words, wordCount, items, itemCount }) {
        const slot = frameNumber % 3, base = Math.ceil(wordCount / STORE_WIDTH), rows = base + Math.ceil(itemCount * ITEM_WORDS / STORE_WIDTH);
        if (!(stores[slot]?.rows >= rows)) {
            if (stores[slot]) drop(stores[slot].texture);
            const room = Math.max(16, 2 ** Math.ceil(Math.log2(rows)));
            stores[slot] = { rows: room, texture: texture("RGBA32F", STORE_WIDTH, room, gl.NEAREST) };
        }
        bind("store", stores[slot].texture);
        put(words, wordCount, 0);
        put(items, itemCount * ITEM_WORDS, base);
        return base * STORE_WIDTH;
    }

    let main = null;
    const on = layer => layer ? layer.surface : main;
    const weights = new Float32Array(BLUR_TAPS + 1);

    /** Copies what glass looks at, small and blurred if it blurs. */
    function take(snap) {
        const { x, y, reduction, sigma } = snap, blurs = sigma > 0;
        const width = Math.ceil(snap.width / reduction), height = Math.ceil(snap.height / reduction);
        const input = snap.input ?? on(snap.source);
        const format = snap.material && linearFormat !== "RGBA16F" ? "RGBA8" : linearFormat;
        const first = pool.borrow(blurs ? format : "SRGB8_ALPHA8", width, height);
        const pass = (target, u, input, left, top, right, bottom) => {
            gl.uniform2i(u.origin, left, top);
            gl.uniform2i(u.last, right - 1, bottom - 1);
            bind("source", input.texture);
            if (u.lit) {
                gl.uniform1i(u.lit, +Boolean(input.glow));
                bind("glow", input.glow?.texture ?? nothing);
            }
            onto(target, width, height, true);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        pool.attach(snap, first);
        if (snap.parts) {
            row ??= finish(start(ROW_VERTEX, ROW_FRAGMENT));
            const u = row();
            gl.uniform4fv(u.rects, cropRects(snap));
            gl.uniform2f(u.size, width, height);
            bind("source", input.texture);
            onto(first, width, height, true);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, snap.parts.length);
            return;
        }
        if (!blurs) {
            pass(first, look(), input, snap.input ? 0 : x, snap.input ? 0 : y, snap.width, snap.height);
            return;
        }
        let u = shrink();
        gl.uniform1i(u.blockSize, reduction);
        pass(first, u, input, snap.input ? 0 : x, snap.input ? 0 : y, snap.width, snap.height);
        const second = pool.borrow(first.format, width, height);
        u = soften();
        gl.uniform1i(u.radius, blurWeights(sigma, weights));
        gl.uniform1fv(u.weights, weights);
        gl.uniform2i(u.axis, 1, 0);
        pass(second, u, first, 0, 0, width, height);
        gl.uniform2i(u.axis, 0, 1);
        pass(first, u, second, 0, 0, width, height);
        pool.give(second);
    }

    function emits(draw, frame) {
        if (draw.kind === EMISSION) return Boolean(draw.picture.surface.glow);
        if (draw.kind !== SURFACE) return false;
        const lights = 4 * (draw.first + SURFACE_SLOT.lights);
        return (draw.snap && draw.record?.glass) || frame.words[lights + 3] > 0;
    }

    const params = new Float32Array(100);
    function drawOne(draw, frame, base, target, masked, lighting = false) {
        const { width, height, dpr } = frame;
        const { kind, area: [left, top, right, bottom] } = draw;
        const emit = kind === EMISSION;
        if (emit && (!draw.picture.surface.glow || (target.glow && !lighting))) return;
        if (lighting) gl.blendFunc(emit ? gl.ONE : gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        if (kind === ITEMS || kind === PAINTED || emit) {
            const u = draw.fragment ? draw.fragment.use() : kind === ITEMS ? item() : paint();
            if (draw.fragment) gl.uniform1f(u.dpr, dpr);
            gl.uniform1i(u.masked, +masked);
            gl.uniform1i(u.first, base + draw.first * ITEM_WORDS);
            gl.uniform2f(u.extent, width, height);
            for (const i of SLOTS) if (draw.pages[i]) bind(`page${i}`, draw.pages[i].texture);
            let saved;
            if (kind !== ITEMS) {
                const picture = draw.picture?.surface ?? draw.picture;
                gl.uniform1f(u.dpr, dpr);
                gl.uniform1i(u.emitting, +emit);
                gl.uniform1i(u.lighting, +lighting);
                if (emit && !lighting) saved = saveDestination(u, target, frame, draw.area);
                bind("picture", emit ? picture.glow.texture : picture?.texture ?? nothing);
            }
            gl.bindVertexArray(plain);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, draw.count);
            if (saved) finishComposite(saved);
            return;
        }
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(left, top, right - left, bottom - top);
        if (kind === SURFACE) {
            drawMaterial(draw, frame, target, masked, lighting);
        } else if (kind === GLASS) {
            const u = lens();
            gl.uniform1i(u.masked, +masked);
            gl.uniform4fv(u.params, packBackdrop(draw.record, width / dpr, height / dpr, dpr, params));
            gl.uniform4fv(u.region, draw.snap.region);
            gl.uniform1f(u.cropOffset, draw.snap.offset ?? 0);
            gl.uniform1f(u.easePx, draw.record.easePx ?? 0);
            gl.uniform2i(u.clips, draw.clips, draw.clipCount);
            bind("source", draw.snap.surface.texture);
            gl.bindVertexArray(plain);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        } else {
            const batch = batches.get(draw.record.id);
            if (batch) {
                const u = wall();
                gl.uniform1i(u.masked, +masked);
                gl.uniform2i(u.clips, draw.clips, draw.clipCount);
                objects.drawTiles(u, batch, draw.record, width / dpr, height / dpr, dpr);
            }
        }
        gl.disable(gl.SCISSOR_TEST);
    }

    function render(frame) {
        const { width, height, passes } = frame;
        pool.captures(passes);
        frameNumber++;
        if (main?.width !== width || main.height !== height) {
            if (main) {
                pool.give(main.glow);
                discard(main);
            }
            main = surface("RGBA8", width, height);
        }
        const base = store(frame);
        gl.bindVertexArray(plain);
        let clipSurface, activeStack;
        // A Behind capture may precede the pass that uses it.
        for (const { draws } of passes) for (const draw of draws)
            if (draw.kind === SURFACE && draw.snap) draw.snap.material = true;
        for (const { target, clear, snaps, draws } of passes) {
            if (target) target.surface ??= pool.borrow("RGBA8", width, height);
            gl.disable(gl.BLEND);
            for (const snap of snaps) if (!snap.surface) take(snap);
            if (clear || draws.length) {
                const shown = on(target);
                onto(shown, width, height, Boolean(clear));
                if (clear) {
                    shown.solid = blitting || clear[3] >= 1;
                    pool.give(shown.glow);
                    shown.glow = null;
                    shown.lightBounds = null;
                    gl.clearColor(...clear);
                    gl.clear(gl.COLOR_BUFFER_BIT);
                }
                gl.enable(gl.BLEND);
                // Replay coverage in one pass on the light attachment. A new contour mask
                // overwrites the old one, so finish the pending range before changing masks.
                let start = shown.glow ? 0 : -1, fresh = false;
                const shade = end => {
                    if (start < 0 || start === end) return;
                    onto(shown.glow, width, height, fresh);
                    if (fresh) {
                        gl.clearColor(0, 0, 0, 0);
                        gl.clear(gl.COLOR_BUFFER_BIT);
                        fresh = false;
                    }
                    for (; start < end; start++) {
                        const draw = draws[start];
                        drawOne(draw, frame, base, shown, (draw.contourClips ?? clipStack).length > 0, true);
                    }
                    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                };
                for (let i = 0; i < draws.length; i++) {
                    const draw = draws[i], stack = draw.contourClips ?? clipStack;
                    if (stack.length && activeStack !== stack) {
                        shade(i);
                        activeStack = stack;
                        clipSurface ??= pool.borrow("R8", width, height);
                        onto(clipSurface, width, height, true);
                        gl.clearColor(1, 1, 1, 1);
                        gl.clear(gl.COLOR_BUFFER_BIT);
                        drawClips(stack, frame.dpr, 0);
                        onto(shown, width, height, false);
                        bind("clipMask", clipSurface.texture);
                    }
                    // On a transparent layer even light below alpha must survive separately.
                    // Prefer half floats to avoid quantizing at every mask and nested layer.
                    if (!shown.solid && emits(draw, frame)) {
                        if (shown === main) includeLight(main, draw.area);
                        if (!shown.glow) {
                            start = i;
                            fresh = true;
                            shown.glow = pool.borrow(linearFormat, width, height);
                            onto(shown, width, height, false);
                        }
                    }
                    drawOne(draw, frame, base, shown, stack.length > 0);
                }
                shade(draws.length);
            }
            // A layer is only looked at once, by what puts it on the one below.
            for (const { source } of snaps) if (source && source !== target) release(source);
            for (const { picture } of draws) if (picture?.layer) release(picture);
        }
        for (const { snaps } of passes) for (const snap of snaps) pool.releaseCapture(snap);
        pool.give(clipSurface);
        // Rows of the canvas count from the bottom.
        const [l, t, r, b] = main.lightBounds ?? zero;
        if (!main.glow || l || t || r < width || b < height) {
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, main.fbo);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
            gl.blitFramebuffer(0, 0, width, height, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        }
        if (main.glow) {
            presentLight ??= finish(start(FULLSCREEN, PRESENT_LIGHT));
            presentLight();
            gl.disable(gl.BLEND);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, width, height);
            gl.bindVertexArray(plain);
            bind("source", main.texture);
            bind("glow", main.glow.texture);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(l, height - b, r - l, b - t);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.disable(gl.SCISSOR_TEST);
        }
        pool.tidy();
    }
    function release(layer) {
        if (!layer.surface) return;
        pool.give(layer.surface.glow);
        layer.surface.glow = null;
        pool.give(layer.surface);
        layer.surface = null;
    }

    return {
        stats, render, stamp, createPicture, createPage, dispose, dropPage: discard,
        async compileFragment(source, lanes) {
            const program = start(ITEM_VERTEX, fragmentShader(source, lanes));
            try {
                return { use: finish(program), lanes };
            } catch (error) {
                drop(program.p);
                throw error;
            }
        },
        uploadContour, releaseContour, drawSurface, pushContourClip, popClip, clipBlit,
        dropPicture(picture) { drop(picture.texture); },
        uploadQuadBatch: objects.uploadQuadBatch, releaseQuadBatch: objects.releaseQuadBatch,
    };
}

const attributes = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false };

/**
 * Finds out on `canvas`, which nobody sees, whether this browser has WebGL2. Resolves to null if not,
 * and else to what mosaic_renderer.js opens drivers with. `onLost` and `onRestored` get the engine
 * whose context went, and came back empty.
 */
export async function openWebGl(canvas, { onLost = () => {}, onRestored = () => {} } = {}) {
    const probe = canvas.getContext("webgl2", { ...attributes, preserveDrawingBuffer: false });
    if (!probe || probe.isContextLost()) return null;
    const leave = () => probe.getExtension("WEBGL_lose_context")?.loseContext();
    return {
        resident(target) {
            const gl = target.getContext("webgl2", { ...attributes, preserveDrawingBuffer: false });
            if (!gl || gl.isContextLost()) return null;
            leave();
            let inner = createEngine(gl), lost = false;
            const engine = {
                kind: "webgl2", canvas: target, capabilities: { ...capabilities, resident: true, emission: true, packedCrops: true },
                get stats() { return inner.stats; },
                isLost: () => lost || gl.isContextLost(),
                dispose() {
                    target.removeEventListener("webglcontextlost", lose);
                    target.removeEventListener("webglcontextrestored", restore);
                    if (!lost) inner.dispose();
                    lost = true;
                },
            };
            for (const name of ["render", "compileFragment", "stamp", "createPage", "dropPage", "createPicture", "dropPicture", "uploadQuadBatch", "releaseQuadBatch",
                "uploadContour", "releaseContour", "pushContourClip", "popClip", "drawSurface"])
                engine[name] = (...args) => { if (!lost) return inner[name](...args); };
            function lose(event) {
                // Without this the context would not come back.
                event.preventDefault();
                lost = true;
                onLost(engine);
            }
            function restore() {
                inner = createEngine(gl);
                lost = false;
                onRestored(engine);
            }
            target.addEventListener("webglcontextlost", lose);
            target.addEventListener("webglcontextrestored", restore);
            return engine;
        },
        blitting: lost => initWebGl(canvas, lost),
        dispose: leave,
    };
}
