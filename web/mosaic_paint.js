// Colors, paints and masks. Everything up to `brushes` is arithmetic without a canvas, and matches
// packages/mosaic_render_wgpu/shaders/gradient.wgsl: colors are linear, and a sampled paint is
// premultiplied.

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

function fromOklab([L, a, b]) {
    const l = (L + 0.39633778 * a + 0.21580376 * b) ** 3;
    const m = (L - 0.105561346 * a - 0.06385417 * b) ** 3;
    const s = (L - 0.08948418 * a - 1.2914855 * b) ** 3;
    return [4.0767417 * l - 3.3077116 * m + 0.23096994 * s,
        -1.268438 * l + 2.6097574 * m - 0.34131938 * s,
        -0.0041960863 * l - 0.7034186 * m + 1.7076147 * s];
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

/** End points of a linear gradient. One that is given by an angle spans `rect`. */
function lineOf({ kind, coords }, [x, y, w, h]) {
    if (kind === LINE) return coords;
    const dx = Math.cos(coords[0] * Math.PI / 180), dy = Math.sin(coords[0] * Math.PI / 180);
    const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2, cx = x + w / 2, cy = y + h / 2;
    return [cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half];
}

/** Function from a point to its place on the ramp of `paint`, before the extend mode. */
function rampParameter(paint, rect) {
    const [a, b, c, d] = paint.kind <= ANGLE ? lineOf(paint, rect) : paint.coords;
    if (paint.kind <= ANGLE) {
        const dx = c - a, dy = d - b, len = dx * dx + dy * dy;
        return len < 1e-9 ? () => 0 : (x, y) => ((x - a) * dx + (y - b) * dy) / len;
    }
    if (paint.kind === ANGULAR) return (x, y) => fract((Math.atan2(y - b, x - a) - c) / TAU);
    const rx = Math.max(c, 1e-6), ry = Math.max(d, 1e-6);
    return paint.kind === RADIAL ? (x, y) => Math.hypot((x - a) / rx, (y - b) / ry) :
        (x, y) => Math.abs(x - a) / rx + Math.abs(y - b) / ry;
}

const spline = (a, b, c, d, t) => 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t +
    (3 * b - a - 3 * c + d) * t * t * t);

function meshSampler({ coords: [ox, oy, w, h], cols, rows, space, colors }) {
    const grid = colors.map(c => [...toSpace(c, space).map(v => v * c[3]), c[3]]);
    const at = (x, y) => grid[clamp(y, 0, rows - 1) * cols + clamp(x, 0, cols - 1)];
    return (x, y) => {
        const gx = clamp((x - ox) / Math.max(w, 1e-6), 0, 1) * (cols - 1);
        const gy = clamp((y - oy) / Math.max(h, 1e-6), 0, 1) * (rows - 1);
        const x0 = Math.floor(gx), y0 = Math.floor(gy), v = [0, 0, 0, 0];
        for (let i = 0; i < 4; i++) {
            const row = [-1, 0, 1, 2].map(j => spline(at(x0 - 1, y0 + j)[i], at(x0, y0 + j)[i],
                at(x0 + 1, y0 + j)[i], at(x0 + 2, y0 + j)[i], gx - x0));
            v[i] = spline(...row, gy - y0);
        }
        const alpha = clamp(v[3], 0, 1);
        const rgb = v.slice(0, 3).map(c => alpha > 1e-7 ? c / alpha : c);
        return [...fromSpace(rgb, space).map(c => c * alpha), alpha];
    };
}

function blend(dst, src, mode) {
    if (mode === ADDITIVE) return [dst[0] + src[0], dst[1] + src[1], dst[2] + src[2], dst[3]];
    const keep = 1 - src[3];
    if (mode === MULTIPLY)
        return [dst[0] * (keep + src[0]), dst[1] * (keep + src[1]), dst[2] * (keep + src[2]), dst[3]];
    return src.map((v, i) => v + dst[i] * keep);
}

const premultiplied = ([r, g, b, a]) => [r * a, g * a, b * a, a];

/**
 * Function from a point to the premultiplied linear color of `paint` there. With `table`, ramps
 * come from a table instead of being mixed for every point.
 */
function sampler(paint, rect, table = false) {
    if (paint.kind === SOLID) {
        const color = premultiplied(paint.color);
        return () => color;
    }
    if (paint.kind === MESH) return meshSampler(paint);
    if (paint.kind !== STACK) {
        const place = rampParameter(paint, rect), mode = paint.extend;
        const ramp = t => premultiplied(rampAt(paint, t));
        if (!table) return (x, y) => ramp(extended(place(x, y), mode));
        const colors = Array.from({ length: TABLE_SIZE }, (_, i) => ramp(i / (TABLE_SIZE - 1)));
        return (x, y) => colors[Math.round(extended(place(x, y), mode) * (TABLE_SIZE - 1))];
    }
    return stackSampler(paint.layers, 1, rect, table);
}

/** The opacity of a layer goes to every layer of a stack in it, like in the native renderer. */
function stackSampler(layers, opacity, rect, table) {
    const flat = [];
    const add = (list, outer) => {
        for (const { blend: mode, opacity: own, paint } of list) {
            const alpha = outer * clamp(own, 0, 1);
            if (paint?.kind !== STACK) {
                if (paint) flat.push({ mode, alpha, at: sampler(paint, rect, table) });
            } else if (mode) flat.push({ mode, alpha: 1, at: stackSampler(paint.layers, alpha, rect, table) });
            // A source-over stack blends with what is below it, layer by layer.
            else add(paint.layers, alpha);
        }
    };
    add(layers, opacity);
    return (x, y) => flat.reduce((dst, { mode, alpha, at }) =>
        blend(dst, at(x, y).map(v => v * alpha), mode), [0, 0, 0, 0]);
}

/** Premultiplied linear color of `paint` at a point. `rect` is the box that it fills. */
export const samplePaint = (paint, x, y, rect) => sampler(paint, rect)(x, y);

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
            const place = rampParameter(paint, rect), [x, y, w, h] = area;
            const ends = [place(x, y), place(x + w, y), place(x, y + h), place(x + w, y + h)];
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
function split([r, g, b, a]) {
    const cover = [Math.min(r, a), Math.min(g, a), Math.min(b, a)], light = [r - cover[0], g - cover[1], b - cover[2]];
    return { cover: a > 0 ? [...cover.map(v => v / a), a] : [0, 0, 0, 0], light };
}

const lit = light => Math.max(...light) > 1 / 512;

const rasters = new Map();
const MAX_RASTERS = 48;

/** Paint over `area` as canvases: one to lay over what is below, and one to add if it glows. */
function raster(paint, rect, area, dpr) {
    const key = JSON.stringify([paint, rect, area, dpr]);
    let made = rasters.get(key);
    if (made) {
        rasters.delete(key);
        rasters.set(key, made);
        return made;
    }
    const [x, y, w, h] = area;
    const scale = Math.min(dpr, Math.sqrt(RASTER_PIXELS / Math.max(1, w * h)));
    const cols = Math.max(1, Math.ceil(w * scale)), rows = Math.max(1, Math.ceil(h * scale));
    const at = sampler(paint, rect, true);
    const cover = new ImageData(cols, rows), light = new ImageData(cols, rows);
    let glows = false;
    for (let row = 0, i = 0; row < rows; row++) for (let col = 0; col < cols; col++, i += 4) {
        const color = split(at(x + (col + 0.5) / scale, y + (row + 0.5) / scale));
        for (let c = 0; c < 3; c++) cover.data[i + c] = encode(color.cover[c]) * 255 + 0.5;
        cover.data[i + 3] = color.cover[3] * 255 + 0.5;
        if (!lit(color.light)) continue;
        glows = true;
        for (let c = 0; c < 3; c++) light.data[i + c] = encode(Math.min(1, color.light[c])) * 255 + 0.5;
        light.data[i + 3] = 255;
    }
    made = [cover, ...glows ? [light] : []].map(image => {
        const canvas = document.createElement("canvas");
        canvas.width = cols;
        canvas.height = rows;
        canvas.getContext("2d").putImageData(image, 0, 0);
        return canvas;
    });
    made.scale = scale;
    rasters.set(key, made);
    if (rasters.size > MAX_RASTERS) rasters.delete(rasters.keys().next().value);
    return made;
}

/** Limits `area` to the part of the canvas that can show, so that a huge shape costs no more. */
function visible(ctx, [x, y, w, h], dpr) {
    const right = ctx.canvas.width / dpr, bottom = ctx.canvas.height / dpr;
    const lo = [Math.floor(clamp(x, 0, right)), Math.floor(clamp(y, 0, bottom))];
    const hi = [Math.ceil(clamp(x + w, 0, right)), Math.ceil(clamp(y + h, 0, bottom))];
    return [...lo, Math.max(1, hi[0] - lo[0]), Math.max(1, hi[1] - lo[1])];
}

/**
 * Canvas styles that draw `paint`, in order, each with the operation to draw it with. `rect` is the
 * box that the paint fills and `area` what will be drawn, both without a transform.
 */
export function brushes(ctx, paint, rect, area, dpr) {
    if (!paint) return [];
    if (isPlain(paint)) {
        const { cover, light } = split(samplePaint(paint, 0, 0, rect));
        return [
            ...cover[3] > 0 ? [{ style: css(cover), op: "source-over" }] : [],
            ...lit(light) ? [{ style: css([...light, 1]), op: "lighter" }] : [],
        ];
    }
    const native = paint.kind < MESH && gradient(ctx, paint, rect, area);
    if (native) return [{ style: native, op: "source-over" }];
    const box = visible(ctx, area, dpr), made = raster(paint, rect, box, dpr);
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

/** Value of a mask, from 0 to 1, where its content has this premultiplied linear color. */
export function maskCoverage({ luminance, opacity, inverted }, [r, g, b, a]) {
    const value = clamp((luminance ? 0.2126 * r + 0.7152 * g + 0.0722 * b : a) * clamp(opacity, 0, 1), 0, 1);
    return inverted ? 1 - value : value;
}

/** Color of an image at a point of `mask`, mixed from the four pixels around it. */
function imageSampler(image, { rect: [x, y, w, h], uv: [u, v, uw, vh] }) {
    const { width, height, data } = image;
    const texel = (px, py) => {
        const i = 4 * (clamp(py, 0, height - 1) * width + clamp(px, 0, width - 1));
        return [decode(data[i] / 255), decode(data[i + 1] / 255), decode(data[i + 2] / 255), data[i + 3] / 255];
    };
    return (px, py) => {
        const tx = (u + (px - x) / w * uw) * width - 0.5, ty = (v + (py - y) / h * vh) * height - 0.5;
        const x0 = Math.floor(tx), y0 = Math.floor(ty), fx = tx - x0, fy = ty - y0;
        const a = texel(x0, y0), b = texel(x0 + 1, y0), c = texel(x0, y0 + 1), d = texel(x0 + 1, y0 + 1);
        return premultiplied(a.map((_, i) => lerp(lerp(a[i], b[i], fx), lerp(c[i], d[i], fx), fy)));
    };
}

/**
 * Combined alpha of `masks` for `width` x `height` device pixels from the point `left`, `top`. A
 * mask is 0 outside of its bounds, inverted or not. `imageOf` returns the ImageData of a key.
 */
export function maskAlpha(masks, imageOf, left, top, width, height, dpr) {
    // The native renderer draws a lone paint mask as it is, whatever it says to combine it with.
    const alone = masks.length === 1 && !masks[0].key;
    const total = new Uint8ClampedArray(width * height);
    if (!alone && masks[0]?.composite === INTERSECT) total.fill(255);
    for (const mask of masks) {
        const one = new Uint8ClampedArray(total.length), [x, y, w, h] = mask.rect;
        const image = mask.key ? imageOf(mask.key) : null;
        const at = !mask.key ? mask.paint && sampler(mask.paint, mask.rect, true) : image && imageSampler(image, mask);
        // Pixels whose centers are inside.
        const x0 = Math.max(0, Math.ceil((x - left) * dpr - 0.5)), x1 = Math.min(width, Math.ceil((x + w - left) * dpr - 0.5));
        const y0 = Math.max(0, Math.ceil((y - top) * dpr - 0.5)), y1 = Math.min(height, Math.ceil((y + h - top) * dpr - 0.5));
        const flat = mask.paint && !mask.key && isPlain(mask.paint) ? maskCoverage(mask, at(x, y)) * 255 : null;
        if (at) for (let row = y0; row < y1; row++) {
            if (flat !== null) one.fill(flat, row * width + x0, row * width + Math.max(x0, x1));
            else for (let col = x0; col < x1; col++)
                one[row * width + col] = 255 * maskCoverage(mask, at(left + (col + 0.5) / dpr, top + (row + 0.5) / dpr));
        }
        combineMasks(total, one, alone ? ADD : mask.composite);
    }
    return total;
}
