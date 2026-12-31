// Colors, paints and masks. Everything up to `brushes` is arithmetic without a canvas, and matches
// packages/mosaic_render_wgpu/shaders/gradient.wgsl: colors are linear, and a sampled paint is
// premultiplied. A resident engine works paints out by itself, from what `packPaint` writes.
import { PAINT } from "./mosaic_gpu_contract.js";

const TAU = Math.PI * 2;
const OKLAB = 0, OKLCH = 1, LINEAR = 2, SRGB = 3;
const REPEAT = 1, REFLECT = 2;
const SOLID = 1, LINE = 2, ANGLE = 3, RADIAL = 4, ANGULAR = 5, DIAMOND = 6, MESH = 7, STACK = 8;
const ADDITIVE = 256, MULTIPLY = 512;

/** Canvas stops per segment of a ramp. The canvas mixes sRGB between them. */
export const RAMP_STEPS = 32;
const MAX_STOPS = 2048;
const TABLE_SIZE = 1024;
/** Pixels of a paint that has to be sampled one by one. Larger areas are scaled up. */
const RASTER_PIXELS = 1 << 18;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const lerp = (a, b, t) => a + (b - a) * t;
export const encode = x => x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
export const decode = x => x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);

// Rows of the matrices in packages/mosaic_core.
function toOklab([r, g, b]) {
    const l = Math.cbrt(0.41222146 * r + 0.53633255 * g + 0.051445995 * b);
    const m = Math.cbrt(0.2119035 * r + 0.6806995 * g + 0.10739696 * b);
    const s = Math.cbrt(0.08830246 * r + 0.28171885 * g + 0.6299787 * b);
    return [0.21045426 * l + 0.7936178 * m - 0.004072047 * s,
        1.9779985 * l - 2.4285922 * m + 0.4505937 * s,
        0.025904037 * l + 0.78277177 * m - 0.80867577 * s];
}

function fromOklab(c, out = [0, 0, 0]) {
    const L = c[0], a = c[1], b = c[2];
    const l = (L + 0.39633778 * a + 0.21580376 * b) ** 3;
    const m = (L - 0.105561346 * a - 0.06385417 * b) ** 3;
    const s = (L - 0.08948418 * a - 1.2914855 * b) ** 3;
    out[0] = 4.0767417 * l - 3.3077116 * m + 0.23096994 * s;
    out[1] = -1.268438 * l + 2.6097574 * m - 0.34131938 * s;
    out[2] = -0.0041960863 * l - 0.7034186 * m + 1.7076147 * s;
    return out;
}

const toSpace = (c, space) => space === LINEAR ? c.slice(0, 3) :
    space === SRGB ? [encode(c[0]), encode(c[1]), encode(c[2])] : toOklab(c);
const fromSpace = (c, space) => space === LINEAR ? c :
    space === SRGB ? c.map(decode) : fromOklab(c);

/** Mixes two colors that are not premultiplied. Alpha weighs in, so transparent has no hue. */
export function mixColors(a, b, t, space) {
    const alpha = lerp(a[3], b[3], t);
    const wa = alpha > 1e-7 ? (1 - t) * a[3] / alpha : 1 - t;
    const wb = alpha > 1e-7 ? t * b[3] / alpha : t;
    const x = toSpace(a, space), y = toSpace(b, space);
    if (space !== OKLCH) return [...fromSpace(x.map((v, i) => v * wa + y[i] * wb), space), alpha];
    const xc = Math.hypot(x[1], x[2]), yc = Math.hypot(y[1], y[2]);
    let xh = Math.atan2(x[2], x[1]), yh = Math.atan2(y[2], y[1]);
    // Gray has no hue of its own.
    if (xc < 1e-4 && yc >= 1e-4) xh = yh;
    else if (yc < 1e-4 && xc >= 1e-4) yh = xh;
    let arc = (yh - xh) % TAU;
    if (arc > Math.PI) arc -= TAU;
    if (arc < -Math.PI) arc += TAU;
    const c = xc * wa + yc * wb, h = xh + arc * t;
    return [...fromOklab([x[0] * wa + y[0] * wb, c * Math.cos(h), c * Math.sin(h)]), alpha];
}

function rampAt({ stops, space }, t) {
    if (!stops.length) return [0, 0, 0, 0];
    if (stops.length === 1 || t <= stops[0].at) return stops[0].color;
    if (t >= stops.at(-1).at) return stops.at(-1).color;
    const i = stops.findIndex(s => s.at > t), a = stops[i - 1], b = stops[i];
    const span = b.at - a.at;
    return mixColors(a.color, b.color, span > 1e-6 ? (t - a.at) / span : 0, space);
}

const fract = x => x - Math.floor(x);
function extended(t, mode) {
    if (mode === REPEAT) return fract(t);
    if (mode === REFLECT) {
        const f = fract(t * 0.5) * 2;
        return f > 1 ? 2 - f : f;
    }
    return clamp(t, 0, 1);
}

/** Puts the end points of a linear gradient in `out`. One that is given by an angle spans `rect`. */
function lineOf({ kind, coords }, rect, out = [0, 0, 0, 0]) {
    if (kind === LINE) {
        for (let i = 0; i < 4; i++) out[i] = coords[i];
        return out;
    }
    const dx = Math.cos(coords[0] * Math.PI / 180), dy = Math.sin(coords[0] * Math.PI / 180);
    const half = (Math.abs(rect[2] * dx) + Math.abs(rect[3] * dy)) / 2, cx = rect[0] + rect[2] / 2, cy = rect[1] + rect[3] / 2;
    out[0] = cx - dx * half;
    out[1] = cy - dy * half;
    out[2] = cx + dx * half;
    out[3] = cy + dy * half;
    return out;
}

const spline = (a, b, c, d, t) => 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t +
    (3 * b - a - 3 * c + d) * t * t * t);

/**
 * The operations that draw `paint`, in order. Layers of a stack that covers like the layers around it
 * are among them, with its opacity in theirs, like in the native renderer. A stack that blends in
 * another way is drawn by itself, between a PUSH and a POP. `colors` holds what does not depend on
 * where the paint is: a solid color, a table of the ramp or the grid of a mesh.
 */
function flatten(paint) {
    let ops = flattened.get(paint);
    if (ops) return ops;
    ops = [];
    const add = (one, mode, alpha) => {
        if (one.kind !== STACK) {
            ops.push({ code: one.kind === ANGLE ? PAINT.LINE : one.kind, mode, alpha, paint: one, colors: null, line: new Float64Array(4) });
            return;
        }
        if (mode) ops.push({ code: PAINT.PUSH, mode: 0, alpha: 1 });
        for (const { blend, opacity, paint: inner } of one.layers) {
            if (!inner) continue;
            const own = alpha * clamp(opacity, 0, 1);
            add(inner, blend, own);
        }
        if (mode) ops.push({ code: PAINT.POP, mode, alpha: 1 });
    };
    add(paint, 0, 1);
    flattened.set(paint, ops);
    return ops;
}
const flattened = new WeakMap();

/** Depth of stacks in a paint that are drawn by themselves. More than the engines keep apart is rare. */
export const MAX_GROUPS = 4;

/** Premultiplied colors of a ramp at even steps, or of a mesh in the space that it mixes in. */
function colorsOf({ code, paint }) {
    if (code === PAINT.SOLID) return Float64Array.from(premultiplied(paint.color));
    if (code === PAINT.MESH) return Float64Array.from(paint.colors.flatMap(c => [...toSpace(c, paint.space).map(v => v * c[3]), c[3]]));
    const table = new Float64Array(4 * TABLE_SIZE);
    for (let i = 0; i < TABLE_SIZE; i++) table.set(premultiplied(rampAt(paint, i / (TABLE_SIZE - 1))), 4 * i);
    return table;
}

/**
 * Samples paints point by point without making anything for a point. The result of `at` is in
 * `r`, `g`, `b` and `a`, premultiplied and linear, until the next call.
 */
class Sampler {
    r = 0;
    g = 0;
    b = 0;
    a = 0;
    #ops = [];
    #table = false;
    #held = new Float64Array(4 * MAX_GROUPS);
    #mixed = new Float64Array(4);

    /** With `table`, ramps come from a table instead of being mixed for every point. */
    use(paint, rect, table = false) {
        this.#ops = flatten(paint);
        this.#table = table;
        for (const op of this.#ops) {
            if (op.code >= PAINT.PUSH) continue;
            if (op.code === PAINT.LINE) lineOf(op.paint, rect, op.line);
            else if (op.code !== PAINT.SOLID) op.line.set(op.paint.coords);
            if (table || op.code === PAINT.SOLID || op.code === PAINT.MESH) op.colors ??= colorsOf(op);
        }
        return this;
    }

    at(x, y) {
        let r = 0, g = 0, b = 0, a = 0, depth = 0;
        const held = this.#held;
        for (let i = 0; i < this.#ops.length; i++) {
            const op = this.#ops[i], { alpha, mode } = op;
            let sr, sg, sb, sa;
            if (op.code === PAINT.PUSH) {
                if (depth < MAX_GROUPS) {
                    held[4 * depth] = r;
                    held[4 * depth + 1] = g;
                    held[4 * depth + 2] = b;
                    held[4 * depth + 3] = a;
                }
                depth++;
                r = g = b = a = 0;
                continue;
            }
            if (op.code === PAINT.POP) {
                sr = r;
                sg = g;
                sb = b;
                sa = a;
                depth--;
                const from = 4 * Math.min(depth, MAX_GROUPS - 1);
                r = held[from];
                g = held[from + 1];
                b = held[from + 2];
                a = held[from + 3];
            } else {
                let colors = op.colors, from = 0;
                if (op.code === PAINT.MESH) {
                    this.#mesh(op, x, y);
                    colors = this.#mixed;
                } else if (op.code !== PAINT.SOLID) {
                    const t = extended(place(op, x, y), op.paint.extend);
                    if (this.#table) from = 4 * Math.round(t * (TABLE_SIZE - 1));
                    else colors = premultiplied(rampAt(op.paint, t));
                }
                sr = colors[from] * alpha;
                sg = colors[from + 1] * alpha;
                sb = colors[from + 2] * alpha;
                sa = colors[from + 3] * alpha;
            }
            if (mode === ADDITIVE) {
                r += sr;
                g += sg;
                b += sb;
                continue;
            }
            const keep = 1 - sa;
            if (mode === MULTIPLY) {
                r *= keep + sr;
                g *= keep + sg;
                b *= keep + sb;
                continue;
            }
            r = sr + r * keep;
            g = sg + g * keep;
            b = sb + b * keep;
            a = sa + a * keep;
        }
        this.r = r;
        this.g = g;
        this.b = b;
        this.a = a;
    }

    #mesh({ paint: { cols, rows, space }, colors, line }, x, y) {
        const out = this.#mixed;
        const gx = clamp((x - line[0]) / Math.max(line[2], 1e-6), 0, 1) * (cols - 1);
        const gy = clamp((y - line[1]) / Math.max(line[3], 1e-6), 0, 1) * (rows - 1);
        const x0 = Math.floor(gx), y0 = Math.floor(gy), t = gx - x0;
        for (let i = 0; i < 4; i++) out[i] = spline(
            meshRow(colors, cols, x0, clamp(y0 - 1, 0, rows - 1), i, t), meshRow(colors, cols, x0, clamp(y0, 0, rows - 1), i, t),
            meshRow(colors, cols, x0, clamp(y0 + 1, 0, rows - 1), i, t), meshRow(colors, cols, x0, clamp(y0 + 2, 0, rows - 1), i, t),
            gy - y0);
        const alpha = clamp(out[3], 0, 1);
        if (alpha > 1e-7) for (let i = 0; i < 3; i++) out[i] /= alpha;
        if (space === SRGB) for (let i = 0; i < 3; i++) out[i] = decode(out[i]);
        else if (space !== LINEAR) fromOklab(out, out);
        for (let i = 0; i < 3; i++) out[i] *= alpha;
        out[3] = alpha;
    }
}

function meshRow(colors, cols, x, y, channel, t) {
    const from = 4 * y * cols + channel;
    return spline(colors[from + 4 * clamp(x - 1, 0, cols - 1)], colors[from + 4 * clamp(x, 0, cols - 1)],
        colors[from + 4 * clamp(x + 1, 0, cols - 1)], colors[from + 4 * clamp(x + 2, 0, cols - 1)], t);
}

/** Place of a point on the ramp of an operation, before the extend mode. */
function place({ code, line }, x, y) {
    const a = line[0], b = line[1], c = line[2], d = line[3];
    if (code === PAINT.LINE) {
        const dx = c - a, dy = d - b, len = dx * dx + dy * dy;
        return len < 1e-9 ? 0 : ((x - a) * dx + (y - b) * dy) / len;
    }
    if (code === PAINT.ANGULAR) return fract((Math.atan2(y - b, x - a) - c) / TAU);
    const rx = Math.max(c, 1e-6), ry = Math.max(d, 1e-6);
    return code === PAINT.RADIAL ? Math.hypot((x - a) / rx, (y - b) / ry) : Math.abs(x - a) / rx + Math.abs(y - b) / ry;
}

const premultiplied = ([r, g, b, a]) => [r * a, g * a, b * a, a];

const sampler = new Sampler();

/** Premultiplied linear color of `paint` at a point. `rect` is the box that it fills. */
export function samplePaint(paint, x, y, rect) {
    sampler.use(paint, rect).at(x, y);
    return [sampler.r, sampler.g, sampler.b, sampler.a];
}

export function css(color) {
    const [r, g, b] = color.map(v => clamp(encode(clamp(v, 0, 1)), 0, 1) * 255);
    return `rgba(${r},${g},${b},${clamp(color[3], 0, 1)})`;
}

/** Stops of one pass over the ramp, close enough together for a canvas to mix. */
function rampStops({ stops, space }) {
    if (!stops.length) return [];
    const out = [{ at: 0, color: rampAt({ stops, space }, 0) }];
    for (let i = 1; i < stops.length; i++) {
        const a = stops[i - 1], b = stops[i], lo = clamp(a.at, 0, 1), hi = clamp(b.at, 0, 1);
        if (a.at > 1 || b.at < 0) continue;
        for (let k = 0; k <= RAMP_STEPS; k++) {
            const at = lerp(lo, hi, k / RAMP_STEPS), span = b.at - a.at;
            out.push({ at, color: mixColors(a.color, b.color, span > 1e-6 ? (at - a.at) / span : k / RAMP_STEPS, space) });
        }
    }
    out.push({ at: 1, color: rampAt({ stops, space }, 1) });
    return out;
}

/**
 * Stops for ramp places `from` to `to`, both whole numbers, with the ramp repeated or reflected in
 * between. The offsets run from 0 to 1. Null if there would be too many.
 */
export function gradientStops(paint, from = 0, to = 1) {
    const ramp = rampStops(paint);
    if (ramp.length * (to - from) > MAX_STOPS) return null;
    const mirrored = ramp.map(({ at, color }) => ({ at: 1 - at, color })).reverse();
    const out = [];
    for (let k = from; k < to; k++) {
        const period = paint.extend === REFLECT && k % 2 ? mirrored : ramp;
        for (const { at, color } of period) out.push({ at: clamp((k - from + at) / (to - from), 0, 1), color });
    }
    return out;
}

/** Native canvas gradient for `paint` over `area`, or null if a canvas has none that looks alike. */
function gradient(ctx, paint, rect, area) {
    const { kind, extend } = paint;
    let made, from = 0, to = 1;
    if (kind === ANGULAR) {
        if (!ctx.createConicGradient) return null;
        const [cx, cy, start] = paint.coords;
        made = () => ctx.createConicGradient(start, cx, cy);
    } else if (kind <= ANGLE || (kind === RADIAL && paint.coords[2] === paint.coords[3] && paint.coords[2] > 0)) {
        if (extend) {
            const [x, y, w, h] = area, op = { code: kind === RADIAL ? PAINT.RADIAL : PAINT.LINE,
                line: kind === RADIAL ? paint.coords : lineOf(paint, rect) };
            const ends = [place(op, x, y), place(op, x + w, y), place(op, x, y + h), place(op, x + w, y + h)];
            to = Math.max(1, Math.ceil(Math.max(...ends)));
            from = kind === RADIAL ? 0 : Math.min(to - 1, Math.floor(Math.min(...ends)));
        }
        if (kind === RADIAL) {
            const [cx, cy, r] = paint.coords;
            made = () => ctx.createRadialGradient(cx, cy, 0, cx, cy, r * to);
        } else {
            const [ax, ay, bx, by] = lineOf(paint, rect), dx = bx - ax, dy = by - ay;
            // A canvas paints nothing between two equal points.
            if (dx * dx + dy * dy < 1e-9) return css(rampAt(paint, 0));
            made = () => ctx.createLinearGradient(ax + dx * from, ay + dy * from, ax + dx * to, ay + dy * to);
        }
    } else return null;
    const stops = gradientStops(paint, from, to);
    if (!stops) return null;
    const result = made();
    for (const { at, color } of stops) result.addColorStop(at, css(color));
    return result;
}

const isPlain = paint => paint.kind === SOLID || (paint.kind === STACK && paint.layers.every(l => !l.paint || isPlain(l.paint)));

/** Splits a sampled color into what a canvas can lay over others and the light it can only add. */
export function split([r, g, b, a]) {
    const cover = [Math.min(r, a), Math.min(g, a), Math.min(b, a)], light = [r - cover[0], g - cover[1], b - cover[2]];
    return { cover: a > 0 ? [...cover.map(v => v / a), a] : [0, 0, 0, 0], light };
}

/** Light below this does not show. */
const DARK = 1 / 512;
const lit = light => Math.max(...light) > DARK;

/** Canvases with sampled paints, by what is in them. The least recently used one is first. */
const rasters = new Map();
const MAX_RASTERS = 48;
/** The raster that a paint was last drawn with, and the numbers that it was made for. */
const lastRaster = new WeakMap();
/** ImageData to fill again, for the cover and the light. */
const sheets = [null, null];

/** Numbers that a raster depends on besides its colors, from the corner of the box that it fills. */
function rasterPlace(paint, rect, area, dpr) {
    const out = [rect[2], rect[3], area[0] - rect[0], area[1] - rect[1], area[2], area[3], dpr];
    for (const { code, paint: one } of flatten(paint)) {
        if (code === PAINT.SOLID || code >= PAINT.PUSH || one.kind === ANGLE) continue;
        const [a, b, c, d] = one.coords;
        out.push(a - rect[0], b - rect[1], one.kind === LINE ? c - rect[0] : c, one.kind === LINE ? d - rect[1] : d);
    }
    return out;
}
/** Paints that scroll keep their raster: places differ by rounding alone. */
const sameplace = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1 / 512);

function sheet(slot, cols, rows) {
    const old = sheets[slot];
    if (old?.width === cols && old.height === rows) {
        old.data.fill(0);
        return old;
    }
    return sheets[slot] = new ImageData(cols, rows);
}

/** Paint over `area` as canvases: one to lay over what is below, and one to add if it glows. */
function raster(paint, rect, area, dpr) {
    const spot = rasterPlace(paint, rect, area, dpr), last = lastRaster.get(paint);
    let key = last?.key;
    if (!last || !sameplace(last.spot, spot)) {
        const colors = flatten(paint).map(({ code, mode, alpha, paint: one }) => one && code !== PAINT.SOLID ?
            [code, mode, alpha, one.space, one.extend, one.cols, one.stops ?? one.colors, one.kind === ANGLE && one.coords[0]] :
            [code, mode, alpha, one?.color]);
        key = JSON.stringify([colors, spot.map(v => Math.round(v * 256))]);
        lastRaster.set(paint, { key, spot });
    }
    let made = rasters.get(key);
    if (made) {
        rasters.delete(key);
        rasters.set(key, made);
        return made;
    }
    const [x, y, w, h] = area;
    const scale = Math.min(dpr, Math.sqrt(RASTER_PIXELS / Math.max(1, w * h)));
    const cols = Math.max(1, Math.ceil(w * scale)), rows = Math.max(1, Math.ceil(h * scale));
    const at = sampler.use(paint, rect, true), cover = sheet(0, cols, rows), paper = cover.data;
    let light = null, glow = null;
    for (let row = 0, i = 0; row < rows; row++) for (let col = 0; col < cols; col++, i += 4) {
        at.at(x + (col + 0.5) / scale, y + (row + 0.5) / scale);
        const { r, g, b, a } = at, cr = Math.min(r, a), cg = Math.min(g, a), cb = Math.min(b, a);
        if (a > 0) {
            paper[i] = encode(cr / a) * 255 + 0.5;
            paper[i + 1] = encode(cg / a) * 255 + 0.5;
            paper[i + 2] = encode(cb / a) * 255 + 0.5;
            paper[i + 3] = a * 255 + 0.5;
        }
        const lr = r - cr, lg = g - cg, lb = b - cb;
        if (Math.max(lr, lg, lb) <= DARK) continue;
        light ??= sheet(1, cols, rows);
        glow = light.data;
        glow[i] = encode(Math.min(1, lr)) * 255 + 0.5;
        glow[i + 1] = encode(Math.min(1, lg)) * 255 + 0.5;
        glow[i + 2] = encode(Math.min(1, lb)) * 255 + 0.5;
        glow[i + 3] = 255;
    }
    // A pattern copies the canvas that it is made from, so those of the oldest raster can go on.
    let spare = [];
    if (rasters.size >= MAX_RASTERS) {
        const [oldest, canvases] = rasters.entries().next().value;
        rasters.delete(oldest);
        spare = canvases;
    }
    made = [];
    for (const image of light ? [cover, light] : [cover]) {
        const canvas = spare[made.length] ?? document.createElement("canvas");
        canvas.width = cols;
        canvas.height = rows;
        canvas.getContext("2d").putImageData(image, 0, 0);
        made.push(canvas);
    }
    made.scale = scale;
    rasters.set(key, made);
    return made;
}

/**
 * The part of `area` to sample a paint in, in whole pixels from the corner of `rect`, so that it only
 * depends on what moves with the shape. A shape much larger than the canvas is cut down to what can
 * show, so that it costs no more.
 */
function sampled(ctx, rect, [x, y, w, h], dpr) {
    let left = Math.floor(x - rect[0]), top = Math.floor(y - rect[1]);
    let right = Math.ceil(x + w - rect[0]), bottom = Math.ceil(y + h - rect[1]);
    const width = ctx.canvas.width / dpr, height = ctx.canvas.height / dpr;
    if ((right - left) * (bottom - top) > 4 * width * height) {
        left = Math.floor(clamp(left, -rect[0], width - rect[0]));
        top = Math.floor(clamp(top, -rect[1], height - rect[1]));
        right = Math.ceil(clamp(right, -rect[0], width - rect[0]));
        bottom = Math.ceil(clamp(bottom, -rect[1], height - rect[1]));
    }
    return [rect[0] + left, rect[1] + top, Math.max(1, right - left), Math.max(1, bottom - top)];
}

/** An opaque color that needs only the cover pass of a canvas. */
export const opaqueSolid = paint => paint?.kind === SOLID && paint.color[3] === 1 &&
    Math.max(paint.color[0], paint.color[1], paint.color[2]) <= 1;

/**
 * Canvas styles that draw `paint`, in order, each with the operation to draw it with. `rect` is the
 * box that the paint fills and `area` what will be drawn, both without a transform.
 */
export function brushes(ctx, paint, rect, area, dpr) {
    if (!paint) return [];
    if (opaqueSolid(paint)) return [{ style: css(paint.color), op: "source-over" }];
    if (isPlain(paint)) {
        const { cover, light } = split(samplePaint(paint, 0, 0, rect));
        return [
            ...cover[3] > 0 ? [{ style: css(cover), op: "source-over" }] : [],
            ...lit(light) ? [{ style: css([...light, 1]), op: "lighter" }] : [],
        ];
    }
    const native = paint.kind < MESH && gradient(ctx, paint, rect, area);
    if (native) return [{ style: native, op: "source-over" }];
    const box = sampled(ctx, rect, area, dpr), made = raster(paint, rect, box, dpr);
    return made.map((canvas, i) => {
        const style = ctx.createPattern(canvas, "no-repeat");
        style.setTransform(new DOMMatrix().translate(box[0], box[1]).scale(1 / made.scale));
        return { style, op: i ? "lighter" : "source-over" };
    });
}

/** Calls `draw` once per brush of `paint`, with the fill and stroke styles set. */
export function paintWith(ctx, paint, rect, area, dpr, draw) {
    for (const { style, op } of brushes(ctx, paint, rect, area, dpr)) {
        ctx.save();
        if (op !== "source-over") ctx.globalCompositeOperation = op;
        ctx.fillStyle = ctx.strokeStyle = style;
        draw();
        ctx.restore();
    }
}

const packed = new WeakMap();

/**
 * Words of a paint for a resident engine, without its places. Every operation has three of them, and
 * then its colors:
 *
 *     operation of PAINT, blend mode, opacity, number of colors
 *     coordinates: start and step of a line, center and inverse radii, center and start angle, corner
 *         and inverse size of a mesh, or the premultiplied color of a solid
 *     color space, extend mode, columns and rows of a mesh
 *
 * A stop is two words, its color in the space that it mixes in with its alpha, then its place. A
 * color of a mesh is one word, premultiplied.
 */
function packColors(paint) {
    let made = packed.get(paint);
    if (made) return made;
    const list = flatten(paint), out = [];
    for (const { code, mode, alpha, paint: one } of list) {
        const stops = one?.stops ?? one?.colors ?? [];
        out.push(code, mode, alpha, stops.length, ...code === PAINT.SOLID ? premultiplied(one.color) : [0, 0, 0, 0],
            // A mesh mixes OKLCH like OKLab, without going around the hues.
            code === PAINT.MESH && one.space === OKLCH ? 0 : one?.space ?? 0, one?.extend ?? 0, one?.cols ?? 0, one?.rows ?? 0);
        if (code === PAINT.MESH) out.push(...colorsOf({ code, paint: one }));
        else for (const { at, color } of stops) {
            const c = toSpace(color, one.space);
            if (one.space === OKLCH) out.push(c[0], Math.hypot(c[1], c[2]), Math.atan2(c[2], c[1]), color[3], at, 0, 0, 0);
            else out.push(...c, color[3], at, 0, 0, 0);
        }
    }
    // Where a canvas has a gradient that looks alike, it cannot show more light than there is.
    const [{ code, paint: one }] = list.length ? list : [{}];
    const native = paint.kind !== STACK && (code === PAINT.LINE || code === PAINT.ANGULAR || (code === PAINT.RADIAL && one.coords[2] === one.coords[3]));
    made = { ops: list, words: new Float32Array(out), glows: !native };
    packed.set(paint, made);
    return made;
}

/** Appends the coordinates of a single paint to `out`, counted from `x`, `y` if they are places. */
export function placesOf({ kind, coords }, x, y, out) {
    const places = kind === ANGLE ? 0 : kind === LINE ? 4 : 2;
    coords.forEach((v, i) => out.push(i < places ? v - (i % 2 ? y : x) : v));
}

/** Whether a canvas has a gradient of its own that looks like `paint`. */
export const isNative = paint => !packColors(paint).glows;

/** One premultiplied sRGB color for a paint that is the same everywhere, or null. */
export function solidOf(paint) {
    // A solid goes straight into an item. Avoid building paint operations, a color table
    // and a buffer for every new label or icon facet as it comes into view.
    if (!isPlain(paint)) return null;
    // Opaque SDR colors need neither alpha conversion nor a separate light component.
    if (opaqueSolid(paint)) {
        const [r, g, b] = paint.color;
        return [level(r), level(g), level(b), 1];
    }
    const rgba = paint.kind === SOLID ? premultiplied(paint.color) : samplePaint(paint, 0, 0, [0, 0, 0, 0]);
    const { cover, light } = split(rgba), shines = lit(light), alpha = clamp(cover[3], 0, 1);
    for (let i = 0; i < 3; i++)
        cover[i] = Math.min(1, level(cover[i]) * alpha + (shines ? level(light[i]) : 0));
    cover[3] = alpha;
    return cover;
}

// A canvas keeps whole levels of a CSS color.
const level = v => Math.round(clamp(encode(clamp(v, 0, 1)), 0, 1) * 255) / 255;

const line = new Float64Array(4);

/**
 * Writes the operations of `paint` over `rect` to `out` from the float `at`, and returns how it went:
 * the number of `floats` and `ops`, and whether it can glow. `room(n)` returns the array to write to
 * once it has room for `n` more floats.
 */
export function packPaint(paint, rect, room) {
    const made = packColors(paint), { out, at } = room(made.words.length);
    out.set(made.words, at);
    let i = at;
    for (const op of made.ops) {
        const { code, paint: one } = op;
        if (code === PAINT.LINE) {
            lineOf(one, rect, line);
            const dx = line[2] - line[0], dy = line[3] - line[1], length = dx * dx + dy * dy;
            out[i + 4] = line[0];
            out[i + 5] = line[1];
            out[i + 6] = length < 1e-9 ? 0 : dx / length;
            out[i + 7] = length < 1e-9 ? 0 : dy / length;
        } else if (code > PAINT.SOLID && code < PAINT.PUSH) {
            const { coords } = one, ends = code !== PAINT.ANGULAR;
            out[i + 4] = coords[0];
            out[i + 5] = coords[1];
            out[i + 6] = ends ? 1 / Math.max(coords[2], 1e-6) : coords[2];
            out[i + 7] = ends ? 1 / Math.max(coords[3], 1e-6) : 0;
        }
        i += 12 + 4 * out[i + 3] * (code === PAINT.MESH ? 1 : 2);
    }
    return made;
}

export const ADD = 0, SUBTRACT = 1, INTERSECT = 2, EXCLUDE = 3;

/** Folds the mask `src` into `dst` in place. Both hold one alpha byte per pixel. */
export function combineMasks(dst, src, op) {
    for (let i = 0; i < dst.length; i++) {
        const d = dst[i], s = src[i];
        dst[i] = op === ADD ? Math.min(255, d + s) : op === SUBTRACT ? Math.max(0, d - s) :
            Math.round((op === INTERSECT ? s * d : s * (255 - d) + d * (255 - s)) / 255);
    }
    return dst;
}

const coverageOf = ({ luminance, opacity, inverted }, r, g, b, a) => {
    const value = clamp((luminance ? 0.2126 * r + 0.7152 * g + 0.0722 * b : a) * clamp(opacity, 0, 1), 0, 1);
    return inverted ? 1 - value : value;
};

/** Value of a mask, from 0 to 1, where its content has this premultiplied linear color. */
export const maskCoverage = (mask, [r, g, b, a]) => coverageOf(mask, r, g, b, a);

const DECODED = Float64Array.from({ length: 256 }, (_, i) => decode(i / 255));

/** Samples an image like a paint, with the color mixed from the four pixels around a point. */
class ImageSampler {
    r = 0;
    g = 0;
    b = 0;
    a = 0;

    constructor(image, { rect, uv }) {
        this.image = image;
        this.rect = rect;
        this.uv = uv;
    }
    #mix(channel, x0, y0, fx, fy) {
        const { width, height, data } = this.image;
        const left = clamp(x0, 0, width - 1), right = clamp(x0 + 1, 0, width - 1);
        const top = clamp(y0, 0, height - 1) * width, bottom = clamp(y0 + 1, 0, height - 1) * width;
        const a = data[4 * (top + left) + channel], b = data[4 * (top + right) + channel];
        const c = data[4 * (bottom + left) + channel], d = data[4 * (bottom + right) + channel];
        return channel === 3 ? lerp(lerp(a / 255, b / 255, fx), lerp(c / 255, d / 255, fx), fy) :
            lerp(lerp(DECODED[a], DECODED[b], fx), lerp(DECODED[c], DECODED[d], fx), fy);
    }
    at(px, py) {
        const { image: { width, height }, rect, uv } = this;
        const tx = (uv[0] + (px - rect[0]) / rect[2] * uv[2]) * width - 0.5, ty = (uv[1] + (py - rect[1]) / rect[3] * uv[3]) * height - 0.5;
        const x0 = Math.floor(tx), y0 = Math.floor(ty), fx = tx - x0, fy = ty - y0, a = this.#mix(3, x0, y0, fx, fy);
        this.r = this.#mix(0, x0, y0, fx, fy) * a;
        this.g = this.#mix(1, x0, y0, fx, fy) * a;
        this.b = this.#mix(2, x0, y0, fx, fy) * a;
        this.a = a;
    }
}

/**
 * Combined alpha of `masks` for `width` x `height` device pixels from the point `left`, `top`. A
 * mask is 0 outside of its bounds, inverted or not. `imageOf` returns the ImageData of a key.
 */
export function maskAlpha(masks, imageOf, left, top, width, height, dpr) {
    // The native renderer draws a lone paint mask as it is, whatever it says to combine it with.
    const alone = masks.length === 1 && !masks[0].key;
    const total = new Uint8ClampedArray(width * height), one = new Uint8ClampedArray(total.length);
    if (!alone && masks[0]?.composite === INTERSECT) total.fill(255);
    for (const mask of masks) {
        one.fill(0);
        const [x, y, w, h] = mask.rect, image = mask.key ? imageOf(mask.key) : null;
        const at = mask.key ? image && new ImageSampler(image, mask) : mask.paint && sampler.use(mask.paint, mask.rect, true);
        // Pixels whose centers are inside.
        const x0 = Math.max(0, Math.ceil((x - left) * dpr - 0.5)), x1 = Math.min(width, Math.ceil((x + w - left) * dpr - 0.5));
        const y0 = Math.max(0, Math.ceil((y - top) * dpr - 0.5)), y1 = Math.min(height, Math.ceil((y + h - top) * dpr - 0.5));
        const flat = mask.paint && !mask.key && isPlain(mask.paint);
        if (flat) at.at(x, y);
        if (at) for (let row = y0; row < y1; row++) {
            if (flat) one.fill(255 * coverageOf(mask, at.r, at.g, at.b, at.a), row * width + x0, row * width + Math.max(x0, x1));
            else for (let col = x0; col < x1; col++) {
                at.at(left + (col + 0.5) / dpr, top + (row + 0.5) / dpr);
                one[row * width + col] = 255 * coverageOf(mask, at.r, at.g, at.b, at.a);
            }
        }
        combineMasks(total, one, alone ? ADD : mask.composite);
    }
    return total;
}
