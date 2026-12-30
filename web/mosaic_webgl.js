// WebGL2 scratch renderer. Canvas2D blits each result synchronously, so the
// default framebuffer always contains premultiplied, encoded sRGB.
import { BOX_FLOATS, QUAD_FLOATS } from "./mosaic_gpu_contract.js";
import { encode } from "./mosaic_paint.js";
import { blurLevel, packBackdrop } from "./mosaic_web.js";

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
in vec2 world;
uniform vec2 crop;
uniform bool blurred;
uniform float easePx;
const float PI = 3.14159265;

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

vec3 fieldGrad(vec2 p, vec2 h) {
    int i = p.y < 0. ? (p.x < 0. ? 0 : 1) : (p.x < 0. ? 3 : 2);
    float r = min(radii[i], min(h.x, h.y)), n = exps[i];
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

float deflection(float t, float s, float ior) {
    float a = s / max(ior, 1.0001), b = a / sqrt(max(1. - a * a, 1e-6));
    return (t - b) / max(1. + t * b, 1e-6);
}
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
vec3 easedBend(float d, float bz, float dx, float delta) {
    float slope = slopeAt(clamp(length(vec2(d, easePx)) / bz, dx, 1.), dx) * refraction.y / bz;
    float t = abs(slope), a = t * inversesqrt(1. + t * t), ior = refraction.z;
    return refraction.y * sign(slope) * vec3(deflection(t, a, ior - delta),
        deflection(t, a, ior), deflection(t, a, ior + delta));
}
// Match WebGPU's eased_rim: integrate along the normal over one physical pixel.
vec4 easedRim(vec2 base, vec2 normal, float d, float bz, float dx, float fade, float delta) {
    float aa = 1. / rotation.w;
    vec3 travel = abs(easedBend(d + .5 * aa, bz, dx, delta) - easedBend(d - .5 * aa, bz, dx, delta)) * fade;
    float texels = (max(travel.x, max(travel.y, travel.z)) + aa / transform.x) * rotation.w / rotation.z;
    int taps = int(clamp(ceil(texels), 1., 16.));
    vec4 sum = vec4(0);
    for (int i = 0; i < taps; ++i) {
        float along = aa * ((float(i) + .5) / float(taps) - .5);
        vec3 bend = easedBend(d + along, bz, dx, delta) * fade;
        vec2 at = base + normal * (along / transform.x);
        vec4 green = backdrop(at - normal * bend.y);
        if (delta > 0.) {
            vec4 red = backdrop(at - normal * bend.x), blue = backdrop(at - normal * bend.z);
            sum += vec4(red.r, green.g, blue.b, (red.a + green.a + blue.a) / 3.);
        } else sum += green;
    }
    vec4 color = sum / float(taps);
    color.a = clamp(max(color.a, max(color.r, max(color.g, color.b))), 0., 1.);
    return color;
}
float falloff(float dist, float reach) {
    if (reach * reach <= 1e-7) return 0.;
    float x = clamp(1. - dist * dist / (reach * reach), 0., 1.);
    return x * x;
}
vec3 litBy(int i, vec2 normal, float slope, float plateau) {
    vec4 a = params[i], b = params[i + 1], energy = params[i + 2], shape = params[i + 3];
    vec3 light = b.xyz;
    float attenuation = 1.;
    if (a.w < .5 || a.w > 1.5) {
        light = normalize(a.xyz - vec3(world, 0));
        if (a.w > 1.5) {
            float angle = dot(-light, normalize(vec3(b.xy, 0) - a.xyz));
            attenuation = smoothstep(0., max((1. - b.z) * .25, 1e-6), angle - b.z);
        }
        if (b.w > 0.) attenuation *= falloff(distance(a.xy, world), b.w);
    }
    float ct = inversesqrt(slope * slope + 1.), st = slope * ct, ce = length(light.xy);
    float az = ce > 1e-5 ? dot(normal, light.xy / ce) : 1.;
    float nl = st * ce * az + ct * light.z, window = 1.;
    if (energy.w >= 0.) {
        float facing = ce > 1e-5 && st < 0. ? -1. : 1.;
        nl = abs(st) * ce + ct * light.z;
        float angle = acos(clamp(az * facing, -1., 1.));
        float extent = clamp(energy.w, 0., 1.) * PI, core = extent * (1. - clamp(shape.y, 0., 1.));
        window = mix(angle <= core ? 1. : falloff(angle - core, extent - core), 1., plateau);
    }
    nl = mix(nl, light.z, plateau);
    float cs = sqrt(max(1. - shape.x * shape.x, 0.));
    float lobe = nl >= cs ? 1. : nl * cs + sqrt(max(1. - nl * nl, 0.)) * shape.x;
    return energy.rgb * pow(max(lobe, 1e-4), exp2(mix(3., 10., lighting.y))) * window * attenuation;
}

void main() {
    vec2 rel = world - bounds.xy;
    float c = rotation.x, s = rotation.y;
    mat2 turn = mat2(c, s, -s, c);
    vec3 field = fieldGrad(rel * turn, bounds.zw);
    vec2 normal = turn * field.yz;
    float d = field.x, aa = 1. / rotation.w, mask = clamp(.5 - d / aa, 0., 1.);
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
`;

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
void main() {
    float phase = clamp(material.z, 0., 1.);
    float t = clamp((progress - .66 * phase) / .34, 0., 1.);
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
        if (pigment.a < .002) pigment.a = 0.;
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
    local = mix(lo - pad, hi + pad, corner());
    gl_Position = pigment.a > 0. ? clip(local + origin, viewport) : vec4(0, 0, 0, 1);
}
`;

const TILE_FRAGMENT = FRAGMENT + TILE_PARAMS + `
in vec2 local;
flat in vec4 top, bottom, pose, pigment;
flat in float inner;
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
    vec2 u = p[2] - p[0], v = p[3] - p[1];
    float winding = u.x * v.y - u.y * v.x >= 0. ? 1. : -1.;
    vec2 lean = vec2(0);
    float inside = 1e4;
    for (int i = 0; i < 4; ++i) {
        vec2 side = p[(i + 1) & 3] - p[i];
        float len = length(side);
        if (len < 1e-4) continue;
        vec2 n = vec2(side.y, -side.x) * (winding / len);
        float d = dot(p[i] - local, n);
        inside = min(inside, d);
        if (width > 0.) lean += n * clamp(1. - d / width, 0., 1.);
    }
    return vec3(lean, inside);
}
void main() {
    vec2 h = bounds.zw * .5, q = abs(local + origin - bounds.xy - h) - h;
    float coverage = clamp(.5 - max(q.x, q.y) * dpr, 0., 1.);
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
`;

// A device owns all objects made in one context generation. This also
// covers partial initialization if a later compile, link or probe fails.
function createDevice(gl, canvas) {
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
        const uniforms = {};
        for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i--;) {
            const { name } = gl.getActiveUniform(p, i);
            uniforms[name.replace(/\[0\]$/, "")] = gl.getUniformLocation(p, name);
        }
        return () => { gl.useProgram(p); return uniforms; };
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

    function texture() {
        const t = make("Texture");
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        return t;
    }

    let useFloat = !!(gl.getExtension("EXT_color_buffer_float") && gl.getExtension("OES_texture_float_linear"));
    function target(previous, w, h) {
        if (previous?.w === w && previous.h === h) return previous;
        if (previous) { drop(previous.texture); drop(previous.fbo); }
        const t = texture(), fbo = make("Framebuffer");
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        function allocate(format, type) {
            gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, gl.RGBA, type, null);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
            return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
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
        gl.bindTexture(gl.TEXTURE_2D, input);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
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
        ping = target(null, 1, 1);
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
        const u = tile();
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

    return { drawBoxes, drawBackdrop, uploadQuadBatch, drawQuadBatch, releaseQuadBatch, dispose };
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
            depth: false, stencil: false, preserveDrawingBuffer: true,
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
        capabilities: { quadBatches: true, easedRim: true },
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
