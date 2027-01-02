// Draws decoded frames. A resident engine draws them whole on the visible canvas, from the lists
// that `Compositor` makes. Without one a 2D canvas draws, with a GPU driver for the glass and lit
// quads if there is any. Paths are built with the rotation of their shape, but filled without it:
// paints stay where they are when a shape turns.
import {
    FRAGMENT_SHAPE, FRAGMENT_LANES, isMaterial,
    UPLOAD_QUAD_BATCH, DRAW_QUAD_BATCH, RELEASE_QUAD_BATCH, DRAW_SURFACE, PUSH_FOREGROUND_SURFACE, PUSH_CONTOUR_CLIP,
    BACKDROP, CLEAR, GLYPH_UPLOAD, IMAGE, IMAGE_UPLOAD, POP_CLIP, POP_FOREGROUND, POP_LAYER,
    PUSH_CLIP, PUSH_FOREGROUND, PUSH_LAYER, RELEASE_CONTOUR, SHAPE, TEXT, UPLOAD_CONTOUR, FrameDecoder, decodeCommands,
} from "./mosaic_stream.js";
import { css, encode, isNative, maskAlpha, opaqueSolid, packPaint, paintWith, placesOf, solidOf } from "./mosaic_paint.js";
import { drawText, fontCss, inkBox, inkRun, lineBounds, setFont } from "./mosaic_text.js";
import {
    BOX_FLOATS, COVER, GLASS, ITEMS, ITEM_WORDS, LIGHT_WORDS, MAX_BOXES, PAGE_SLOTS, PAINT, PAINTED, QUADS,
    SCRATCH_HEIGHT, SCRATCH_WIDTH, SPILL_WORDS, SURFACE, SURFACE_WORDS, checkBackend, packCrops, packSurface, pageSize, pooledExtent,
} from "./mosaic_gpu_contract.js";
import { EMISSION, alignCrop, blurLevel, openWebGpu, packContourClip } from "./mosaic_web.js";

/**
 * Decides which picture a backdrop samples, like `backdrop_source_bits` in the native renderer.
 * Backdrops that sample what is behind their group share the picture taken for the first of them.
 */
export class SnapshotRuns {
    #depth = -1;
    #rects = [];

    #end() {
        this.#depth = -1;
        this.#rects = [];
    }
    /** Whether `backdrop` can use the picture of the open run. `depth` counts the open layers. */
    shares({ behind, rect }, depth) {
        const open = this.#depth === depth;
        if (behind) {
            if (!open) {
                this.#end();
                this.#depth = depth;
            }
            this.#rects.push(rect);
            return open;
        }
        // Glass within a card of the run is the card's own content. Any other ends the run.
        const [x, y, w, h] = rect;
        const inside = ([rx, ry, rw, rh]) => x >= rx - 0.5 && y >= ry - 0.5 &&
            x + w <= rx + rw + 0.5 && y + h <= ry + rh + 0.5;
        if (open && !this.#rects.some(inside)) this.#end();
        return false;
    }
    /** A layer was just closed, which leaves `depth` open ones. */
    leave(depth) {
        if (this.#depth > depth) this.#end();
    }
}

/** What the browser cannot do of the effect of a backdrop, or an empty string. */
export function missingEffect(s, gpu) {
    if (s.programs || s.kernel.kind === 4) return "Custom WGSL effects do not run in the browser.";
    if (s.kernel.kind > 1) return "Liquid sampling kernels do not run in the browser.";
    const bends = (s.bezel > 0 && s.thickness > 0) || (s.displacement.amplitude > 0 && s.displacement.kind) ||
        s.kernel.kind || (s.bezel > 0 && s.lights.length);
    return bends && !gpu ? "Without WebGPU or WebGL 2, glass only blurs and tints." : "";
}

/**
 * The part of a canvas, in its pixels, that the glass of `s` can look at: what the lens covers,
 * undone by its magnification, and as far around as it bends, displaces, disperses and blurs.
 * Null if that is no number.
 */
function backdropReach(s, dpr) {
    const [x, y, w, h] = s.rect, scale = Math.max(s.scale, 0.05), { amplitude, kind } = s.displacement;
    // Snell bends by up to this much where the surface stands upright. Blue bends the most.
    const index = Math.max(s.index, 1.0001), blue = index + (index - 1) * Math.min(1, Math.max(0, s.dispersion)) * 0.25;
    const bend = s.bezel > 0 && s.thickness > 0 ? s.thickness * Math.sqrt(blue * blue - 1) : 0;
    // These profiles only bend toward the middle, so what they show lies within the lens or across it.
    // The middle of a contour can be anywhere, so its bend always adds up.
    const inward = s.geometry !== 2 && ([0, 1, 2, 4, 7].includes(s.profile) || s.profile === 8);
    const half = v => inward ? Math.max(v / 2 / scale, bend) : v / 2 / scale + bend;
    const reduction = blurLevel(s.sigma * dpr).reduction;
    const pad = (kind ? Math.max(0, amplitude) : 0) + (s.kernel.kind === 1 ? Math.abs(s.kernel.strength) : 0) +
        3 * Math.max(0, s.sigma) + (2 * reduction + 1 / scale + 1) / dpr;
    const c = Math.abs(Math.cos(s.rotation)), sn = Math.abs(Math.sin(s.rotation)), hx = half(w), hy = half(h);
    const ex = c * hx + sn * hy + pad, ey = sn * hx + c * hy + pad;
    const cx = x + w / 2 - s.translate[0] / scale, cy = y + h / 2 - s.translate[1] / scale;
    const crop = { x: (cx - ex) * dpr, y: (cy - ey) * dpr, width: 2 * ex * dpr, height: 2 * ey * dpr };
    return Object.values(crop).every(Number.isFinite) ? crop : null;
}
/** That part in whole blocks, for a picture of it. */
export function backdropCrop(s, width, height, dpr) {
    const reach = backdropReach(s, dpr);
    return reach ? alignCrop(reach, width, height) : { x: 0, y: 0, width, height };
}

function turn(ctx, { rect: [x, y, w, h], rotation }) {
    if (!rotation) return;
    ctx.translate(x + w / 2, y + h / 2);
    ctx.rotate(rotation);
    ctx.translate(-x - w / 2, -y - h / 2);
}

function outline(ctx, shape, offset) {
    const [x, y, w, h] = shape.rect, cx = x + w / 2, cy = y + h / 2;
    if (shape.geometry === 1) {
        ctx.ellipse(cx, cy, Math.max(0, w / 2 + offset), Math.max(0, h / 2 + offset),
            0, shape.start, shape.start + shape.sweep, shape.sweep < 0);
        return;
    }
    if (shape.geometry === 2) {
        for (const { points, closed } of shape.contours) {
            points.forEach(([px, py], i) => i ? ctx.lineTo(cx + px, cy + py) : ctx.moveTo(cx + px, cy + py));
            if (closed && points.length) ctx.closePath();
        }
        return;
    }
    const width = Math.max(0, w + 2 * offset), height = Math.max(0, h + 2 * offset);
    const radii = shape.radii.map(r => Math.max(0, Math.min(r + offset, width / 2, height / 2)));
    if (shape.exps.every(n => n === 2)) {
        ctx.roundRect(x - offset, y - offset, width, height, radii);
        return;
    }
    const pow = (v, n) => Math.sign(v) * Math.pow(Math.abs(v), 2 / Math.max(1, n));
    for (let j = 0; j < 4; j++) {
        const r = radii[j], n = shape.exps[j];
        const ox = cx + (j === 1 || j === 2 ? 1 : -1) * (width / 2 - r);
        const oy = cy + (j < 2 ? -1 : 1) * (height / 2 - r);
        for (let k = 0; k <= 12; k++) {
            const t = (j + 2 + k / 12) * Math.PI / 2;
            const px = ox + r * pow(Math.cos(t), n), py = oy + r * pow(Math.sin(t), n);
            if (!j && !k) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
        }
    }
    ctx.closePath();
}

/** Starts a path with the outline of `shape`, and leaves the transform as it was. */
function trace(ctx, shape, offset = 0) {
    const transform = ctx.getTransform();
    ctx.beginPath();
    turn(ctx, shape);
    outline(ctx, shape, offset);
    ctx.setTransform(transform);
}

/** How far a turned shape reaches from its middle, across and down. */
function halfExtent({ rect, rotation, contours }) {
    let hx = rect[2] / 2, hy = rect[3] / 2;
    if (contours) for (const { points } of contours) for (const point of points) {
        hx = Math.max(hx, Math.abs(point[0]));
        hy = Math.max(hy, Math.abs(point[1]));
    }
    if (!rotation) return [hx, hy];
    const c = Math.abs(Math.cos(rotation)), s = Math.abs(Math.sin(rotation));
    return [c * hx + s * hy, s * hx + c * hy];
}

/** Box around a turned shape, with `pad` more on every side. */
function around(s, pad) {
    const [x, y, w, h] = s.rect, [hx, hy] = halfExtent(s), ex = hx + pad, ey = hy + pad;
    return [x + w / 2 - ex, y + h / 2 - ey, 2 * ex, 2 * ey];
}

/** How the strokes of `s` join, end and cut their corners. */
function strokeStyle(ctx, s) {
    ctx.lineJoin = s.join ? "miter" : "round";
    ctx.lineCap = ["butt", "round", "square"][s.cap] ?? "butt";
    ctx.miterLimit = s.miter || 4;
}

/** Keeps a stroke to the sides of a box in `edges`: 1 left, 2 right, 4 top, 8 bottom. */
function clipToEdges(ctx, shape, { edges, width, offset }) {
    const [x, y, w, h] = shape.rect, pad = width + Math.abs(offset), transform = ctx.getTransform();
    ctx.beginPath();
    turn(ctx, shape);
    if (edges & 1) ctx.rect(x - pad, y - pad, 2 * pad, h + 2 * pad);
    if (edges & 2) ctx.rect(x + w - pad, y - pad, 2 * pad, h + 2 * pad);
    if (edges & 4) ctx.rect(x - pad, y - pad, w + 2 * pad, 2 * pad);
    if (edges & 8) ctx.rect(x - pad, y + h - pad, w + 2 * pad, 2 * pad);
    ctx.clip();
    ctx.setTransform(transform);
}

export function paintShape(ctx, s, dpr) {
    const rule = s.evenOdd ? "evenodd" : "nonzero";
    ctx.save();
    strokeStyle(ctx, s);
    for (const { props: [dx, dy, blur, spread], color } of s.shadows) {
        // A blur filter applied directly to the compositor after a WebGL blit
        // can erase earlier draws on Chromium. Isolate just the shadow's ink.
        const [x, y, w, h] = around(s, Math.abs(spread) + 2 * blur + 1);
        const left = Math.max(0, Math.floor((x + dx) * dpr)), top = Math.max(0, Math.floor((y + dy) * dpr));
        const width = Math.min(ctx.canvas.width, Math.ceil((x + dx + w) * dpr)) - left;
        const height = Math.min(ctx.canvas.height, Math.ceil((y + dy + h) * dpr)) - top;
        if (width <= 0 || height <= 0) continue;
        const shadow = newCanvas(width, height).getContext("2d");
        shadow.setTransform(dpr, 0, 0, dpr, dx * dpr - left, dy * dpr - top);
        shadow.filter = `blur(${Math.max(0, blur * dpr / 2)}px)`;
        trace(shadow, s, spread);
        shadow.fillStyle = css(color);
        shadow.fill(rule);
        ctx.drawImage(shadow.canvas, left / dpr, top / dpr, width / dpr, height / dpr);
    }
    // Contours ignore offsets and edge clips. The current path survives fill, stroke and restore.
    if (s.geometry === 2 && (s.fill || s.strokes.length)) trace(ctx, s);
    // A solid facet needs no paint bounds, brush list or nested canvas state.
    if (opaqueSolid(s.fill)) {
        ctx.fillStyle = css(s.fill.color);
        if (s.geometry !== 2) trace(ctx, s);
        ctx.fill(rule);
    } else if (s.fill) paintWith(ctx, s.fill, s.rect, around(s, 1), dpr, () => {
        if (s.geometry !== 2) trace(ctx, s);
        ctx.fill(rule);
    });
    for (const stroke of s.strokes) {
        if (!stroke.edges || stroke.width <= 0) continue;
        if (s.geometry === 2 && opaqueSolid(stroke.paint)) {
            ctx.lineWidth = stroke.width;
            ctx.strokeStyle = css(stroke.paint.color);
            ctx.stroke();
            continue;
        }
        ctx.save();
        if (stroke.edges !== 15 && !s.geometry) clipToEdges(ctx, s, stroke);
        ctx.lineWidth = stroke.width;
        // A miter can reach past the outline by its limit.
        const reach = (s.join ? ctx.miterLimit : 1) * stroke.width + Math.max(0, stroke.offset) + 1;
        paintWith(ctx, stroke.paint, s.rect, around(s, reach), dpr, () => {
            if (s.geometry !== 2) trace(ctx, s, stroke.offset);
            ctx.stroke();
        });
        ctx.restore();
    }
    ctx.restore();
}

const TRANSPARENT = [0, 0, 0, 0];
const isBox = s => packBox(s) !== null;

/** Floats of `s` for the GPU box pass, or null if only the canvas can draw it. */
export function packBox(s) {
    const stroke = s.strokes[0];
    if (s.geometry === 2 || s.rotation || (s.fill ? s.fill.kind !== 1 : !(stroke?.width > 0)) ||
        s.shadows.length || s.strokes.length > 1 ||
        s.radii.some(r => r !== s.radii[0]) || s.exps.some(n => n !== s.exps[0] || n < 2) ||
        (s.geometry === 1 && s.sweep < 2 * Math.PI)) return null;
    if (stroke && (stroke.edges !== 15 || stroke.paint?.kind !== 1 || stroke.offset !== -stroke.width / 2)) return null;
    const encoded = ([r, g, b, a]) => [encode(r), encode(g), encode(b), a];
    return [...s.rect, ...encoded(s.fill?.color ?? TRANSPARENT), ...encoded(stroke?.paint.color ?? TRANSPARENT),
        s.radii[0], s.exps[0], s.geometry, stroke?.width ?? 0];
}

const lerp = (a, b, t) => a + (b - a) * t;
const smooth = t => t * t * (3 - 2 * t);

/**
 * Draws a batch without a GPU: tiles in one tone each, lit by their tilt, over their shadows. The
 * steps, and how far a tile has come at some progress, are those of QUAD_BATCH_WGSL.
 */
export function paintQuadBatch(ctx, s, instances, count) {
    const [left, top, width, height] = s.bounds, [ox, oy] = s.origin, [lx, ly] = s.lightPos;
    const lamp = Math.max(s.lightHeight, 1), key = s.lightColor.slice(0, 3).map(v => v * s.lightColor[3]);
    const gloss = Math.min(1, Math.max(0, s.gloss)), polish = Math.min(2 * gloss, 1), tiles = [];
    for (let i = 0; i < count; i++) {
        const q = instances.subarray(16 * i, 16 * i + 16), phase = Math.min(1, Math.max(0, q[10]));
        const t = Math.min(1, Math.max(0, (s.progress - phase * 0.66) / 0.34)), z = 1 - smooth(t);
        const mx = (q[0] + q[2] + q[4] + q[6]) / 4, my = (q[1] + q[3] + q[5] + q[7]) / 4;
        const angle = (q[8] + 0.15 * Math.sin(6 * s.time + phase * 2 * Math.PI)) * z, grow = 1 + 0.7 * z;
        const c = Math.cos(angle) * grow, sn = Math.sin(angle) * grow, corners = [];
        for (let k = 0; k < 8; k += 2) {
            const x = q[k] - mx, y = q[k + 1] - my;
            corners.push(c * x - sn * y, sn * x + c * y);
        }
        const alpha = q[15] * Math.min(1, 3 * t), reach = Math.max(...corners.map(Math.abs));
        if (alpha <= 0 || mx + ox + reach < left || mx + ox - reach > left + width ||
            my + oy + reach < top || my + oy - reach - 18.4 * z > top + height) continue;
        tiles.push({ q, mx, my, z, corners, alpha });
    }
    const add = ({ corners }, x, y) => {
        ctx.moveTo(x + corners[0], y + corners[1]);
        for (let k = 2; k < 8; k += 2) ctx.lineTo(x + corners[k], y + corners[k + 1]);
        ctx.closePath();
    };
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();
    if (s.groutColor[3] > 0) {
        ctx.fillStyle = css(s.groutColor);
        ctx.fillRect(left, top, width, height);
    }
    ctx.translate(ox, oy);
    if (s.shadowOffset.some(Boolean)) for (const tile of tiles) {
        const lift = 46 * tile.z / lamp;
        ctx.beginPath();
        add(tile, tile.mx + s.shadowOffset[0] + (tile.mx - lx) * lift, tile.my + s.shadowOffset[1] + (tile.my - ly) * lift);
        ctx.fillStyle = `rgba(0,0,0,${0.5 * tile.alpha})`;
        ctx.fill();
    }
    for (const tile of tiles) {
        const { q, mx, my, z, alpha } = tile, metal = Math.min(1, Math.max(0, q[11]));
        const nx = 0.62 * q[8], ny = 0.62 * q[9], dx = lx - mx, dy = ly - my, far = dx * dx + dy * dy;
        const near = 1 / (1 + far / (4 * lamp * lamp)), n = Math.hypot(nx, ny, 1), l = Math.hypot(dx, dy, lamp);
        const cos = Math.max(0, (nx * dx + ny * dy + lamp) / (n * l));
        const half = Math.max(0, (cos + 1 / n) / Math.sqrt(2 + 2 * lamp / l));
        const shine = polish * Math.pow(Math.min(1, half), lerp(110, 70, metal) * 2 ** (4 * gloss - 2)) * near;
        const sky = smooth(Math.min(1, Math.max(0, ((0.3 * nx - ny) / n + 0.35) / 0.8))), ambient = s.ambient / 0.35;
        const lit = key.map((k, j) => {
            const base = q[12 + j], warm = lerp(1, k, 0.6);
            return lerp(base * (ambient * (0.17 + 0.15 * sky) + 1.25 * cos * near * warm) + (0.55 * k + 2.4 * base) * 0.75 * shine,
                base * (ambient * (0.24 + 0.4 * sky * sky) + 0.72 * cos * near * warm) + (0.75 * base * warm + 0.25 * k) * 1.9 * shine,
                metal) + 0.75 * base * z * near;
        });
        ctx.beginPath();
        add(tile, mx, my - 18.4 * z);
        ctx.fillStyle = css([...lit, alpha]);
        ctx.fill();
    }
    ctx.restore();
}

function newCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

/** Pixels of an upload. The canvas that shows them is only made for those who draw with one. */
class Upload {
    #canvas = null;
    /** The same pixels on the GPU of the resident engine. */
    picture = null;

    constructor(image) { this.image = image; }
    get canvas() {
        if (this.#canvas) return this.#canvas;
        const canvas = this.#canvas = newCanvas(this.image.width, this.image.height);
        canvas.getContext("2d").putImageData(this.image, 0, 0);
        return canvas;
    }
}

/** Takes the pixels of a record. Glyphs are white with their coverage. */
function upload({ op, width, height, offset, length }, pixels) {
    const glyph = op === GLYPH_UPLOAD;
    if (!width || !height || offset + length > pixels.length || length !== width * height * (glyph ? 1 : 4))
        throw new RangeError("Invalid Mosaic texture extent");
    const image = new ImageData(width, height), bytes = pixels.subarray(offset, offset + length);
    if (glyph) {
        image.data.fill(255);
        bytes.forEach((v, i) => { image.data[4 * i + 3] = v; });
    } else image.data.set(bytes);
    return new Upload(image);
}

/** What a list of masks depends on, and the device pixels around all of them. */
function maskBounds(list, width, height, dpr) {
    const key = JSON.stringify([list, width, height, dpr], (_, v) => typeof v === "bigint" ? `${v}` : v);
    const edge = (at, limit) => Math.min(limit, Math.max(0, at));
    const left = edge(Math.floor(Math.min(...list.map(m => m.rect[0])) * dpr), width);
    const top = edge(Math.floor(Math.min(...list.map(m => m.rect[1])) * dpr), height);
    const right = edge(Math.ceil(Math.max(...list.map(m => m.rect[0] + m.rect[2])) * dpr), width);
    const bottom = edge(Math.ceil(Math.max(...list.map(m => m.rect[1] + m.rect[3])) * dpr), height);
    return { key, left, top, right: Math.max(left + 1, right), bottom: Math.max(top + 1, bottom) };
}

/** Canvas with the alpha that `list` leaves of the pixels from `left`, `top`. */
function maskImage(list, images, { left, top, right, bottom }, dpr) {
    const width = right - left, height = bottom - top;
    const alpha = maskAlpha(list, key => images.get(key)?.image, left / dpr, top / dpr, width, height, dpr);
    const image = new ImageData(width, height);
    for (let i = 0; i < alpha.length; i++) image.data[4 * i + 3] = alpha[i];
    return new Upload(image).canvas;
}

// ---- contours ----

/** Bytes of distances to contours that an engine keeps. Those of a frame always stay. */
export const CONTOUR_BYTES = 8 << 20;
/** Texels of the longer side of a contour, and around it. */
const CONTOUR_TEXELS = [128, 1024], CONTOUR_PADDING = [8, 128];
const contoursOf = s => isMaterial(s.op) ? [s.contour, s.medium?.inner].filter(Boolean) : [];

/** How far from its outline `s` draws, and light and shadows with it. */
const lightReach = s => s.spills.reduce((far, { slots }) => Math.max(far, slots[11]), 0);
const shadowReach = s => s.shadows.reduce((far, { props: [dx, dy, blur, spread] }) =>
    Math.max(far, Math.max(0, blur + spread) + Math.max(Math.abs(dx), Math.abs(dy))), 0);
const strokeReach = s => s.strokes.reduce((far, { width, offset }) => Math.max(far, offset + width / 2), 0);

/**
 * Has `build(upload, scale, padding)` make the distances of every contour that the frame uploads, and
 * returns whether it did. They are made once per revision, as large as the frame shows them, and
 * belong to `media` so that a new engine gets the same ones. Only a page that is zoomed in needs finer
 * ones. Building can move the memory with the frame in it.
 */
function buildContours({ contours }, words, pool, dpr, build) {
    let some = false;
    // A record without a length ends the search. The decoder says what is wrong with it.
    for (let i = 0, size = 1; i < words.length && size > 0 && !some; i += size) {
        some = words[i] === UPLOAD_CONTOUR;
        size = words[i + 1] + 65536 * words[i + 2];
    }
    for (const { dpr: known } of contours.values()) some ||= dpr > 1.5 * known;
    if (!some) return false;
    const uses = new Map(), wanted = new Map();
    for (const { id, revision, viewBox, dpr: known } of contours.values()) if (dpr > 1.5 * known) wanted.set(id, { id, revision, viewBox });
    for (const s of decodeCommands(words, pool)) {
        if (s.op === UPLOAD_CONTOUR) {
            const known = contours.get(s.id);
            if (known?.revision !== s.revision || !known.atlas || dpr > 1.5 * known.dpr) wanted.set(s.id, s);
        }
        for (const { id } of contoursOf(s)) {
            const use = uses.get(id) ?? { sizes: [], reach: 0 };
            use.sizes.push(s.rect);
            if (s.spills) use.reach = Math.max(use.reach, lightReach(s), shadowReach(s), strokeReach(s));
            uses.set(id, use);
        }
    }
    for (const upload of wanted.values()) {
        const { id, revision, viewBox: [, , w, h] } = upload, { sizes = [], reach = 0 } = uses.get(id) ?? {};
        const between = (v, [least, most]) => Math.min(most, Math.max(least, v));
        const fit = Math.max(0, ...sizes.map(([, , width, height]) => Math.min(width / w, height / h)));
        const longest = Math.max(w, h), scale = between(fit * dpr * longest, CONTOUR_TEXELS) / longest;
        const padding = Math.ceil(between(fit ? reach / fit * scale : 0, CONTOUR_PADDING));
        contours.set(id, { ...contours.get(id), id, revision, viewBox: upload.viewBox, dpr, atlas: build(upload, scale, padding) });
    }
    return wanted.size > 0;
}

/** Notes the contours that `records` bring and take. Their points are for those who draw paths. */
function keepContours({ contours }, records, released = () => {}) {
    for (const s of records) {
        if (s.op === UPLOAD_CONTOUR) {
            const known = contours.get(s.id);
            contours.set(s.id, { dpr: Infinity, atlas: null, ...(known?.revision === s.revision && known),
                id: s.id, revision: s.revision, viewBox: s.viewBox, rings: s.contours, evenOdd: s.evenOdd });
        } else if (s.op === RELEASE_CONTOUR) {
            contours.delete(s.id);
            released(s.id);
        }
    }
}

/** Base retention. Allow two bytes per canvas pixel for paired line and area masks,
 * capped at twice the base. Pages are allocated only as needed and overflow lasts one frame. */
export const ATLAS_BYTES = 12 << 20;
const atlasBudget = (width, height) => Math.min(2 * ATLAS_BYTES, Math.max(ATLAS_BYTES, 2 * width * height));
const pageBytes = color => pageSize(color)[0] * pageSize(color)[1] * (color ? 4 : 1);

/**
 * Sprites of text, outlines and shadows, drawn once each on a small canvas and kept in pages of a
 * resident engine. A page is cut into shelves, and the shelves that no frame looked at for longest
 * make room for new sprites. One that lost its place is not `live` any more.
 */
export class Atlas {
    #engine;
    #stats;
    #ceiling;
    #pages = [];
    #sprites = new Map();
    #frame = 0;
    #scratch = new Map();
    /** Sprites to rasterize together, and where the next one goes. */
    #moves = [];
    #x = 0;
    #y = 0;
    #row = 0;
    #width = 0;

    constructor(engine, stats, ceiling = ATLAS_BYTES) {
        this.#engine = engine;
        this.#stats = stats;
        this.#ceiling = ceiling;
    }

    get bytes() { return this.#pages.reduce((sum, page) => sum + pageBytes(page.color), 0); }
    get size() { return this.#sprites.size; }

    /** The sprite `key`, or undefined. Keeps it for this frame. */
    find(key) {
        const sprite = this.#sprites.get(key);
        if (sprite) this.touch(sprite);
        return sprite;
    }
    touch(sprite) {
        for (const { shelf } of sprite.pieces) shelf.used = this.#frame;
    }

    /**
     * Makes the sprite `key` of `width` by `height` pixels, with its color or only its coverage.
     * `draw(ctx, x, y)` draws it with its corner at `x`, `y`. Large ones are cut into pieces.
     */
    make(key, width, height, color, draw) {
        const sprite = { key, width, height, color, pieces: [], live: true }, [across] = pageSize(color);
        for (let dy = 0; dy < height; dy += SCRATCH_HEIGHT) for (let dx = 0; dx < width; dx += across) {
            const piece = { dx, dy, x: 0, y: 0, page: null, shelf: null,
                width: Math.min(across, width - dx), height: Math.min(SCRATCH_HEIGHT, height - dy) };
            this.#place(piece, color);
            piece.shelf.sprites.push(sprite);
            piece.shelf.used = this.#frame;
            sprite.pieces.push(piece);
            this.#stage(piece, draw);
        }
        this.#sprites.set(key, sprite);
        this.#stats.sprites++;
        return sprite;
    }

    #place(piece, color) {
        const { width, height } = piece;
        let best = null;
        for (const page of this.#pages) if (page.color === color) for (const shelf of page.shelves) {
            if (shelf.height < height || shelf.x + width > pageSize(color)[0] || (best && best.height <= shelf.height)) continue;
            // A sprite much lower than its shelf wastes the rest.
            if (shelf.height <= 1.25 * height + 8) best = shelf;
        }
        best ??= this.#shelf(Math.ceil(height / 8) * 8, color);
        piece.page = best.page;
        piece.shelf = best;
        piece.x = best.x;
        piece.y = best.y;
        best.x += width;
    }

    /** An empty shelf: on a page with room, on a new page, or in place of stale ones. */
    #shelf(height, color) {
        let page = this.#pages.find(p => p.color === color && p.end + height <= pageSize(color)[1]);
        if (!page && this.bytes + pageBytes(color) > this.#ceiling) {
            // What the last frame showed is most likely needed again right away, so it goes last.
            const freed = this.#evict(height, color, this.#frame - 1) ??
                (this.#release(this.#frame - 1) ? null : this.#evict(height, color, this.#frame));
            if (freed) return freed;
        }
        if (!page) {
            page = { ...this.#engine.createPage(color), color, shelves: [], end: 0 };
            this.#pages.push(page);
        }
        const shelf = { page, x: 0, y: page.end, height, used: -1, sprites: [] };
        page.end += height;
        page.shelves.push(shelf);
        return shelf;
    }

    /** Drops the page that was of no use for longest, if no frame from `since` on showed any of it. */
    #release(since) {
        let best = null, oldest = since;
        for (const page of this.#pages) {
            const used = page.shelves.reduce((last, shelf) => Math.max(last, shelf.used), -1);
            if (used < oldest) {
                best = page;
                oldest = used;
            }
        }
        if (!best) return false;
        this.#pages.splice(this.#pages.indexOf(best), 1);
        this.#drop(best);
        return true;
    }

    /** Joins neighboring shelves that no frame from `since` on showed to one of `height`, the oldest first. */
    #evict(height, color, since) {
        let best = null;
        for (const page of this.#pages) if (page.color === color) {
            const { shelves } = page;
            for (let from = 0; from < shelves.length; from++) {
                let room = 0, used = -1;
                for (let to = from; to < shelves.length && shelves[to].used < since; to++) {
                    room += shelves[to].height;
                    used = Math.max(used, shelves[to].used);
                    if (room < height) continue;
                    if (!best || used < best.used) best = { page, from, to, used, room };
                    break;
                }
            }
        }
        if (!best) return null;
        const { page, from, to, room } = best, old = page.shelves.slice(from, to + 1);
        for (const { sprites } of old) for (const sprite of sprites) if (sprite.live) {
            sprite.live = false;
            this.#sprites.delete(sprite.key);
            this.#stats.evictions++;
        }
        const shelf = { page, x: 0, y: old[0].y, height, used: this.#frame, sprites: [] };
        const rest = room > height ? [{ page, x: 0, y: old[0].y + height, height: room - height, used: -1, sprites: [] }] : [];
        page.shelves.splice(from, to - from + 1, shelf, ...rest);
        return shelf;
    }

    #stage(piece, draw) {
        const { width, height } = piece;
        if (this.#x + width > SCRATCH_WIDTH) {
            this.#x = 0;
            this.#y += this.#row;
            this.#row = 0;
        }
        if (this.#y + height > SCRATCH_HEIGHT) this.flush();
        this.#moves.push({ from: [this.#x, this.#y], page: piece.page, x: piece.x, y: piece.y, width, height,
            draw, dx: piece.dx, dy: piece.dy });
        this.#x += width;
        this.#row = Math.max(this.#row, height);
        this.#width = Math.max(this.#width, this.#x);
    }

    // Some WebGPU implementations import the entire canvas even for a small source rectangle.
    // Pick a bounded size after packing, so the rasterizer sees the same sprite positions.
    #canvas(width, height) {
        let w = SCRATCH_WIDTH, h = SCRATCH_HEIGHT;
        if (this.#engine.kind === "webgpu" && height <= 128) {
            w = width <= 512 ? 512 : width <= 1024 ? 1024 : SCRATCH_WIDTH;
            h = height <= 64 ? 64 : 128;
        }
        const key = `${w}x${h}`;
        let ctx = this.#scratch.get(key);
        if (!ctx) {
            ctx = newCanvas(w, h).getContext("2d", this.#engine.kind === "webgpu" ? { willReadFrequently: false } : undefined);
            this.#scratch.set(key, ctx);
        }
        return ctx;
    }

    /** The context for measuring text. */
    get context() { return this.#canvas(1, 1); }

    /** Draws the packed sprites and sends them to the pages. */
    flush() {
        if (this.#moves.length) {
            const width = this.#width, height = this.#y + this.#row, ctx = this.#canvas(width, height);
            for (const { from: [x, y], width, height, draw, dx, dy } of this.#moves) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(x, y, width, height);
                ctx.clip();
                draw(ctx, x - dx, y - dy);
                ctx.restore();
            }
            this.#engine.stamp(ctx.canvas, width, height, this.#moves);
            ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
            this.#stats.uploads++;
            this.#stats.uploadedPixels += width * height;
            this.#moves.length = 0;
        }
        this.#x = this.#y = this.#row = this.#width = 0;
    }

    begin(ceiling = this.#ceiling) {
        this.#ceiling = ceiling;
        this.#frame++;
    }
    /** Gives up the pages over the ceiling. They only had sprites for this frame. */
    end() {
        while (this.#pages.length > 1 && this.bytes > this.#ceiling) this.#drop(this.#pages.pop());
        this.#stats.atlasBytes = this.bytes;
    }
    #drop(page) {
        for (const { sprites } of page.shelves) for (const sprite of sprites) if (sprite.live) {
            sprite.live = false;
            this.#sprites.delete(sprite.key);
            this.#stats.evictions++;
        }
        this.#engine.dropPage(page);
    }
    /** Decoded shapes and text may survive their device. Never delete its textures on the new one. */
    abandon() {
        for (const sprite of this.#sprites.values()) sprite.live = false;
    }
    /** Forgets everything, when what the sprites look like changed. */
    clear() {
        this.#moves.length = 0;
        this.#scratch.clear();
        this.#x = this.#y = this.#row = this.#width = 0;
        for (const page of this.#pages.splice(0)) this.#drop(page);
    }
}

/**
 * What there is to draw of a shape, in order, besides where it is. `box` leaves a plain box to the
 * shader that does it whole.
 */
function planShape(s, box) {
    const [hx, hy] = halfExtent(s);
    const plan = { box, hx, hy, w: s.rect[2], h: s.rect[3], reach: 1, x: 0, y: 0, seen: -2, still: false, parts: [] };
    if (box) return plan;
    const full = s.geometry === 1 && Math.abs(s.sweep) >= 2 * Math.PI;
    const add = (paint, offset, width, edges, reach, rest) => {
        plan.reach = Math.max(plan.reach, reach);
        plan.parts.push({
            paint, solid: solidOf(paint), offset, width, edges, reach, dx: 0, dy: 0, sigma: 0, dark: false, ...rest,
            // Outlines that a shader can work out by itself, while the shape moves.
            analytic: edges === 15 && (!s.geometry || full),
            sprite: null, phase: new Int32Array(6), words: 0, frame: -1, ops: 0, glows: false,
        });
    };
    for (const { props: [dx, dy, blur, spread], color } of s.shadows) {
        const sigma = Math.max(0, blur) / 2;
        add({ kind: 1, color }, spread, 0, 15, Math.abs(spread) + 3 * sigma + 1 + Math.max(Math.abs(dx), Math.abs(dy)), { dx, dy, sigma, dark: true });
    }
    if (s.fill) add(s.fill, 0, 0, 15, 1);
    for (const { paint, width, offset, edges } of s.strokes) if (paint && edges && width > 0)
        // A miter can reach past the outline by its limit.
        add(paint, offset, width, s.geometry ? 15 : edges, (s.join ? s.miter || 4 : 1) * width + Math.max(0, offset) + 1);
    return plan;
}

// Hidden shapes and analytic draws need no atlas keys. Serialize contours only on first use.
function outlineKey(s, plan) {
    return plan.outline ??= JSON.stringify([s.geometry, s.radii, s.exps, s.rotation, s.start, s.sweep, s.cap, s.join, s.miter,
        s.evenOdd, s.contours, s.geometry || s.rotation ? [plan.w, plan.h] : 0]);
}

function partKey(part) {
    return part.key ??= JSON.stringify([part.offset, part.width, part.edges, part.dark ? part.sigma : null]);
}

/** Pixels that a side of an icon has at most. */
const ICON_SIZE = 256;

/** Whether a sprite in color can hold `plan` without its blurred shadows: light would need another way to mix. */
const flat = ({ parts, box }) => !box && parts.every(({ sigma, dark, paint, solid }) =>
    sigma || (!dark && (solid ? solid[3] >= Math.max(solid[0], solid[1], solid[2]) : isNative(paint))));

/** The shape `records[i]`, with the paths after it that touch if it is one, unless there is only one thing to draw. */
function planIcon(records, i, dpr) {
    const [x, y] = records[i].rect, members = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, parts = 0;
    for (let s; (s = records[i + members.length])?.op === SHAPE && (!members.length || (s.geometry === 2 && members[0].geometry === 2)); members.push(s)) {
        const plan = s.plan ??= planShape(s, isBox(s));
        if (!flat(plan) || (members.length && s.shadows.length)) break;
        let reach = 1, inks = 0;
        for (const part of plan.parts) if (!part.sigma) {
            reach = Math.max(reach, part.reach);
            inks++;
        }
        const [l, t, w, h] = around(s, reach), r = l + w, b = t + h;
        if (members.length && !(l < x1 && r > x0 && t < y1 && b > y0)) break;
        const box = [Math.min(x0, l), Math.min(y0, t), Math.max(x1, r), Math.max(y1, b)];
        if (Math.max(box[2] - box[0], box[3] - box[1]) * dpr > ICON_SIZE) break;
        [x0, y0, x1, y1] = box;
        parts += inks;
    }
    if (parts < 2) return null;
    const places = iconPlaces(members, []);
    return {
        members, places, box: [x0 - x, y0 - y, x1 - x0, y1 - y0],
        plan: { x: 0, y: 0, w: 0, h: 0, seen: -2, still: false, sprite: null, a: 0, b: 0 },
    };
}

function iconKey({ members, places }) {
    const colors = members.map(s => [outlineKey(s, s.plan), s.plan.parts.map(part => {
        const { paint, solid, sigma } = part;
        return !sigma && [partKey(part), solid ?? [paint.kind, paint.space, paint.extend, paint.stops]];
    })]);
    return JSON.stringify([places.map(v => Math.round(v * STILL_STEPS)), colors]);
}

/** Where the shapes of an icon and their gradients are, from the corner of the first. */
function iconPlaces(members, out) {
    const [x, y] = members[0].rect;
    for (const { rect: [l, t, w, h], plan } of members) {
        out.push(l - x, t - y, w, h);
        for (const { paint, solid } of plan.parts) if (!solid) placesOf(paint, x, y, out);
    }
    return out;
}

/** Whether the shapes of `icon` are still what `records` has from `i` on, as far from each other. */
function holds({ members, places }, records, i) {
    for (let k = 0; k < members.length; k++) if (records[i + k] !== members[k]) return false;
    now.length = 0;
    iconPlaces(members, now);
    for (let k = 0; k < places.length; k++) if (Math.abs(now[k] - places[k]) >= 1 / STILL_STEPS) return false;
    return true;
}
const now = [];

const cssOf = ([r, g, b, a], alpha = a) => css([r, g, b, alpha]);
/** Text gets its smoothing for the color it has. A canvas takes gray for the one of a gradient. */
const GRAY = "rgb(127,128,127)";
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
/** Steps of a pixel at which an outline that moves is drawn, and one that stands still. */
const MOVING_STEPS = 4, STILL_STEPS = 256;
/** Texels that a blur is drawn with at least. Enough that mixing them shows no steps. */
const SHADOW_SIGMA = 6;

// The decoder keeps each unchanged record by identity, but edits coordinates and lights in
// place. Compare the packed words and instances bit for bit too. Glass that takes the short
// shader path gets those values straight from its record instead of the word buffer.
function drawKey(pass, previous, dirty, batches) {
    const key = [pass.clear?.length, ...(pass.clear ?? NONE), pass.draws.length], sources = [];
    // Addresses alone cannot distinguish two masks placed in the same recycled
    // shelf. Appending or replacing other sprites, even on this page, is harmless.
    for (const resource of pass.resources ?? NONE) key.push(resource);
    for (const d of pass.draws) {
        // Tile lighting and a changed snapshot only affect their scissored draws. Propagate
        // that damage through subsequent glass without invalidating unrelated crops.
        const tiles = d.kind === QUADS;
        if (tiles) key.push(batches.get(d.record.id));
        const source = tiles ? d.record : d.snap?.stamp;
        if (previous && source !== previous[sources.length]) dirty.push(...d.area);
        sources.push(source);
        key.push(d.kind, tiles ? null : d.record, d.first, d.count, d.picture, d.fragment, d.pages.length, ...d.pages, ...d.area,
            d.clips, d.clipCount, d.snap?.offset);
        if (d.kind === GLASS) {
            key.push(...d.record.rect);
            for (const light of d.record.lights) key.push(...light);
        }
    }
    return { key, sources };
}

const equalKey = (a, b) => a?.length === b.length && b.every((v, i) => Object.is(a[i], v));

// Keep an aligned blur that covers the whole request. When scrolling out of it,
// look a little farther in that direction, within the texture already paid for.
// The grid preserves the downsample phase and the original blur padding stays intact.
function scrollingCrop(snap, previous, width, height) {
    const [x, y, w, h, sigma, reduction] = previous;
    if (sigma !== snap.sigma || reduction !== snap.reduction) return;
    const right = snap.x + snap.width, bottom = snap.y + snap.height;
    if (x <= snap.x && y <= snap.y && x + w >= right && y + h >= bottom &&
        w * h <= 1.125 * snap.width * snap.height) {
        Object.assign(snap, { x, y, width: w, height: h });
        return;
    }
    const horizontal = y === snap.y && h === snap.height;
    if (!horizontal && (x !== snap.x || w !== snap.width)) return;
    const start = horizontal ? snap.x : snap.y, size = horizontal ? snap.width : snap.height;
    const before = horizontal ? x : y, after = before + (horizontal ? w : h);
    const spare = pooledExtent(size / reduction) * reduction - size;
    const extra = Math.floor(Math.min(128, size / 8, spare) / 8) * 8;
    if (!extra) return;
    const forward = start + size > after;
    if (forward ? start < before || start + size - after > extra : start >= before || before - start > extra) return;
    const at = forward ? start : start - extra;
    const crop = horizontal ? { x: at, y, width: size + extra, height: h } : { x, y: at, width: w, height: size + extra };
    Object.assign(snap, alignCrop(crop, width, height));
}

/** Compare the part that was drawn BEFORE each capture. Only a fresh opaque page without
 * layers qualifies. A font change or replacement of a sampled resource breaks the chain. */
class BackdropHistory {
    #keys = [];
    #words = new Uint32Array(0);
    #items = new Uint32Array(0);

    plan(passes, words, items, state, batches) {
        const old = this.#keys, dirty = [];
        this.#keys = [state];
        let same = equalKey(old[0], state), w = 0, k = 0;
        const bits = new Uint32Array(words.buffer), instances = new Uint32Array(items.buffer);
        for (let i = 1; i < passes.length; i++) {
            const pass = passes[i], prev = old[i];
            const { key, sources } = drawKey(passes[i - 1], same && prev?.sources, dirty, batches);
            const end = pass.wordEnd, last = pass.itemEnd;
            same &&= prev?.end === end && prev.last === last && equalKey(prev.key, key);
            for (; same && w < end; w++) same = this.#words[w] === bits[w];
            for (; same && k < last; k++) same = this.#items[k] === instances[k];
            const crops = pass.snaps.map((snap, j) => {
                const prior = prev?.crops[j];
                if (same && !dirty.length && snap.behind && snap.sigma && prior?.behind)
                    scrollingCrop(snap, prior.rect, state[0], state[1]);
                const rect = [snap.x, snap.y, snap.width, snap.height, snap.sigma, snap.reduction];
                if (snap.parts) for (const p of snap.parts) rect.push(p.x, p.y, p.width, p.height);
                const hit = same && equalKey(prior?.rect, rect) &&
                    !(snap.parts ?? [snap]).some(p => overlaps(dirty, p.x, p.y, p.x + p.width, p.y + p.height));
                snap.stamp = hit ? prior.stamp : {};
                if (snap.parts) for (const part of snap.parts) part.stamp = snap.stamp;
                return { rect, stamp: snap.stamp, behind: snap.behind };
            });
            this.#keys.push({ end, last, key, sources, crops });
        }
        const { wordEnd, itemEnd } = passes.at(-1);
        if (this.#words.length < wordEnd) this.#words = new Uint32Array(wordEnd);
        if (this.#items.length < itemEnd) this.#items = new Uint32Array(itemEnd);
        this.#words.set(bits.subarray(0, wordEnd));
        this.#items.set(instances.subarray(0, itemEnd));
    }
}

/**
 * Turns decoded frames into lists of quads for a resident engine: nothing is drawn on a canvas but
 * sprites, once each. A shape that stands still has the outline that the browser draws. While it
 * moves a shader works the outline out, so that no frame has to wait for new sprites, and `unsettled`
 * asks for one more frame once everything stands.
 */
export class Compositor {
    #engine = null;
    #atlas = null;
    #reduce;
    #decoder = new FrameDecoder();
    #history = null;
    #programs = new Map();
    #reported = new Set();
    #media;
    #frame = 0;
    #width = 0;
    #height = 0;
    #dpr = 0;
    #words = new Float32Array(16384);
    #wordCount = 0;
    #items = new Float32Array(4 * ITEM_WORDS * 256);
    #itemCount = 0;
    /** The item that is being put together. */
    #item = new Float32Array(4 * ITEM_WORDS);
    #passes = [];
    /** Revision and size of the batches that the engine has, by id. */
    #batches = new Map();
    /** What the engine has of the distances of contours, by id: `{ tile, atlas, used }`. */
    #tiles = new Map();
    /**
     * Layers that are open, the page first: `{ target, pass, drawn, clips, lit, glow, solid }`. `lit` is where
     * the last light of the pass ends, in its draws and in `drawn`, and `glow` the pixels of the layer
     * that may have light besides their colors. `solid` ones have no holes to the page behind.
     */
    #surfaces = [];
    #batch = null;
    #moved = 0;
    #calm = true;
    #poses = [];
    #room = floats => {
        const at = 4 * this.#wordCount;
        this.#words = grown(this.#words, at, floats);
        this.#wordCount += floats / 4;
        return { out: this.#words, at };
    };

    /** Whether something was drawn in a hurry, and another frame would show it better. */
    unsettled = false;
    stats = { frames: 0, passes: 0, draws: 0, items: 0, snaps: 0, sprites: 0, evictions: 0,
        uploads: 0, uploadedPixels: 0, atlasBytes: 0, contours: 0 };

    /** `media` has the uploaded `images` and `glyphs`, which outlive an engine. */
    constructor(media, reduce) {
        this.#media = media;
        this.#reduce = reduce;
        media.contours ??= new Map();
    }

    get engine() { return this.#engine; }
    /** Goes on with another engine, or with the same one after it lost everything. */
    set engine(engine) {
        this.#history = null;
        this.#programs = new Map();
        this.#atlas?.abandon();
        this.#engine = engine;
        this.#atlas = engine && new Atlas(engine, this.stats);
        this.#batches.clear();
        this.#tiles.clear();
        for (const image of this.#media.images.values()) image.picture = null;
    }

    #fragmentError(id, name, reason) {
        const backend = this.#engine.kind, key = `${backend}/${id}`;
        if (this.#reported.has(key)) return;
        this.#reported.add(key);
        this.#reduce(`Mosaic fragment ${name ? name + " " : ""}#${id} (${backend}) uses its fallback fill. ${reason}`);
    }

    /** One program per device and ID. A restored WebGL context reuses the engine object. */
    async prepareFragments(entries) {
        const engine = this.#engine, programs = this.#programs;
        await Promise.all(entries.map(async ({ id, name, wgsl, glsl }) => {
            programs.set(id, null);
            try {
                const source = engine.kind === "webgpu" ? wgsl : glsl;
                if (typeof source !== "string" || !source.trim()) throw new Error("Missing shader source.");
                programs.set(id, await engine.compileFragment(source, FRAGMENT_LANES));
            } catch (error) {
                if (programs === this.#programs && !engine.isLost()) this.#fragmentError(id, name, error.message);
            }
        }));
    }
    /** What sprites look like has changed. */
    refresh() { this.#history = null; this.#atlas?.clear(); }

    // ---- frames ----

    draw(words, pool, pixels, width, height, dpr) {
        return this.drawRecords(this.#decoder.read(words, pool), pixels, width, height, dpr);
    }

    /** Compose already decoded records. Only device programs belong here, never shader source. */
    drawRecords(stream, pixels, width, height, dpr) {
        keepContours(this.#media, stream, id => {
            if (this.#tiles.delete(id)) this.#engine?.releaseContour(id);
        });
        this.unsettled = false;
        if (!this.#engine || this.#engine.isLost()) {
            // There will be a frame for the next engine, but uploads only come once.
            for (const s of stream) if (s.op === IMAGE_UPLOAD || s.op === GLYPH_UPLOAD) this.#keep(s, pixels);
            return stream.filter(s => s.op === TEXT).map(s => s.said ??= saidBy(s));
        }
        if (dpr !== this.#dpr) this.refresh();
        this.#width = width;
        this.#height = height;
        this.#dpr = dpr;
        this.#frame++;
        const { surfaces, contours, lightSpill } = this.#engine.capabilities ?? {};
        if (contours) this.#shareContours(stream);
        // Whatever the engine cannot do is drawn like before there were surfaces.
        const records = plainMaterials(stream, this.#media, this.#reduce, s => surfaces &&
            (lightSpill || !s.spills?.length) && contoursOf(s).every(it => this.#tile(it)));
        this.#wordCount = this.#itemCount = this.#moved = 0;
        // Unused item slots participate in bitwise history checks. Do not inherit
        // any of them from a later pass of the previous frame.
        this.#item.fill(0);
        this.#passes = [];
        this.#surfaces = [];
        this.#atlas.begin(atlasBudget(width, height));
        this.#open(null);
        const texts = [], runs = new SnapshotRuns(), layers = [];
        let behind = null;
        this.#poses.length = records.length;
        for (let i = 0; i < records.length; i++) {
            const s = records[i];
            switch (s.op) {
            case FRAGMENT_SHAPE:
            case SHAPE: {
                const changing = s.geometry !== 2 && this.#transformChanged(i, s);
                const fragment = s.fragment;
                if (s.op === FRAGMENT_SHAPE) {
                    if (!this.#programs.has(fragment.id)) this.#fragmentError(fragment.id, "", "Program not registered.");
                    fragment.program = this.#programs.get(fragment.id);
                }
                if (fragment?.program && s.fill && (s.geometry === 0 || (s.geometry === 1 && Math.abs(s.sweep) >= 2 * Math.PI)) &&
                    fragment.params?.length === fragment.program.lanes * 4) {
                    this.#shape(s, changing, fragment);
                    break;
                }
                if (changing) s.icon = undefined;
                if (!changing && this.#icon(records, i)) i += s.icon.members.length - 1;
                else this.#shape(s, changing);
                break;
            }
            case TEXT:
                this.#text(s);
                texts.push(s.said ??= saidBy(s));
                break;
            case PUSH_CLIP: this.#pushClip(s); break;
            case PUSH_CONTOUR_CLIP: this.#pushContourClip(s); break;
            case POP_CLIP: if (this.#surface.clips.length > 1) this.#surface.clips.pop(); break;
            case CLEAR: this.#clear(s.color); break;
            case DRAW_QUAD_BATCH: this.#quads(s); break;
            case UPLOAD_QUAD_BATCH:
                this.#engine.uploadQuadBatch(s.id, s.revision, s.instances, s.count);
                this.#batches.set(s.id, { revision: s.revision, count: s.count });
                break;
            case RELEASE_QUAD_BATCH:
                this.#engine.releaseQuadBatch(s.id);
                this.#batches.delete(s.id);
                break;
            case BACKDROP:
            case DRAW_SURFACE: {
                const surface = s.op === DRAW_SURFACE, back = surface ? s.glass?.behind : s.behind;
                if (!surface || s.glass) {
                    const shared = runs.shares({ behind: back, rect: s.rect }, layers.length);
                    if (back && !shared) {
                        // Later glass of the run may look at any part of what is here now.
                        if (this.#surface.pass.draws.length || this.#surface.pass.clear) this.#next();
                        behind = this.#surface.pass;
                    }
                }
                const changing = this.#transformChanged(i, s);
                if (surface) this.#material(s, null, back ? behind : null, null, changing);
                else this.#glass(s, null, back ? behind : null, changing);
                break;
            }
            case PUSH_LAYER:
            case PUSH_FOREGROUND:
            case PUSH_FOREGROUND_SURFACE:
                layers.push(s);
                this.#open({ layer: true });
                if (s.bounds) this.#pushClip({ rect: s.bounds, radii: SHARP, exps: ROUND_EXPS, rotation: 0, inverted: 0 });
                break;
            case POP_LAYER:
            case POP_FOREGROUND: {
                if (!layers.length) throw new RangeError("Unbalanced Mosaic layers");
                const layer = layers.pop(), { target, glow } = this.#close();
                runs.leave(layers.length);
                if (layer.op === PUSH_FOREGROUND_SURFACE) this.#material(layer, target, null, glow);
                else if (s.op === POP_FOREGROUND) this.#glass(layer, target, null);
                else this.#layer(layer, target, glow);
                break;
            }
            case IMAGE: this.#image(s); break;
            case IMAGE_UPLOAD:
            case GLYPH_UPLOAD:
                // Pending masks and glyph runs must see the uploads that preceded them.
                this.#atlas.flush();
                this.#keep(s, pixels);
                break;
            }
        }
        if (layers.length) throw new RangeError("Unbalanced Mosaic layers");
        this.#close();
        this.#atlas.flush();
        if (this.#engine.capabilities?.packedCrops && this.#passes.length > 1 && this.#passes[0].clear?.[3] === 1 &&
            this.#passes.every(p => !p.target && (!p.clear || p.clear[3] === 1) && p.draws.every(d => !d.contourClips))) {
            for (const { snaps } of this.#passes) packCrops(snaps);
            this.#history ??= new BackdropHistory();
            this.#history.plan(this.#passes, this.#words, this.#items, [width, height, dpr], this.#batches);
        } else this.#history = null;
        this.#engine.render({
            width, height, dpr, words: this.#words, wordCount: this.#wordCount,
            items: this.#items, itemCount: this.#itemCount, passes: this.#passes,
        });
        this.#atlas.end();
        this.#calm = !this.#moved;
        this.stats.frames++;
        for (const pass of this.#passes) for (const snap of pass.snaps) if (!snap.cached) this.stats.snaps++;
        this.stats.passes += this.#passes.length;
        this.stats.items += this.#itemCount;
        return texts;
    }

    /** Takes an upload, which the stream only has once. */
    #keep(s, pixels) {
        const { images, glyphs } = this.#media;
        if (s.op === IMAGE_UPLOAD) {
            const old = images.get(s.key)?.picture;
            if (old) this.#engine?.dropPicture(old);
            images.set(s.key, upload(s, pixels));
        } else {
            glyphs.set(s.key, upload(s, pixels));
            this.#media.revision++;
        }
    }

    get #surface() { return this.#surfaces.at(-1); }
    get #clip() { return this.#surfaces.at(-1).clips.at(-1); }

    #open(target) {
        const all = { x0: 0, y0: 0, x1: this.#width, y1: this.#height, first: 0, count: 0, soft: [], contours: NONE };
        // The page keeps what the last frame left there, unless its stream clears it.
        this.#surfaces.push({ target, pass: { target, clear: target && [0, 0, 0, 0], snaps: [], draws: [] },
            drawn: [], clips: [all], lit: null, glow: null, solid: false });
        this.#batch = null;
    }
    #close() {
        const surface = this.#surfaces.pop();
        this.#passes.push(surface.pass);
        this.#batch = null;
        return surface;
    }
    /** Ends the pass, so that the next one can look at what it drew. */
    #next() {
        const surface = this.#surface;
        this.#passes.push(surface.pass);
        surface.pass = { target: surface.target, clear: null, snaps: [], draws: [],
            wordEnd: 4 * this.#wordCount, itemEnd: 4 * ITEM_WORDS * this.#itemCount };
        surface.drawn.length = 0;
        surface.lit = null;
        this.#batch = null;
    }

    // ---- contours ----

    /** What the engine keeps of a contour, if it is still that revision. */
    #tile({ id, revision }) {
        const it = this.#tiles.get(id);
        return it?.tile.revision === revision ? it.tile : null;
    }
    /** Gives the engine the distances that `records` look at, and takes back what none did for longest. */
    #shareContours(records) {
        const { contours } = this.#media, tiles = this.#tiles;
        for (const s of records) for (const { id, revision } of contoursOf(s)) {
            const known = contours.get(id), atlas = known?.revision === revision ? known.atlas : null, old = tiles.get(id);
            if (!atlas) continue;
            if (old?.atlas === atlas) {
                old.used = this.#frame;
                continue;
            }
            const { rgba, width, height, scale, origin } = atlas;
            tiles.delete(id);
            tiles.set(id, { atlas, used: this.#frame,
                tile: this.#engine.uploadContour(id, revision, rgba, width, height, known.viewBox, { scale, origin }) ?? { id, revision } });
            this.stats.contours++;
        }
        let bytes = 0;
        for (const { atlas } of tiles.values()) bytes += atlas.rgba.length;
        if (bytes <= CONTOUR_BYTES) return;
        for (const [id, { atlas, used }] of [...tiles].sort(([, a], [, b]) => a.used - b.used)) {
            if (bytes <= CONTOUR_BYTES || used === this.#frame) return;
            this.#engine.releaseContour(id);
            tiles.delete(id);
            bytes -= atlas.rgba.length;
        }
    }

    // ---- quads ----

    /**
     * Adds the item that was put together, over the pixels that the clip leaves of `x0`, `y0`, `x1`
     * and `y1`. `page` is the one of its sprite, and `picture` what its paint shows.
     */
    #emit(kind, page, x0, y0, x1, y1, picture = null, fragment) {
        const clip = this.#clip, item = this.#item;
        x0 = Math.max(x0, clip.x0);
        y0 = Math.max(y0, clip.y0);
        x1 = Math.min(x1, clip.x1);
        y1 = Math.min(y1, clip.y1);
        if (x0 >= x1 || y0 >= y1) return;
        let batch = this.#batch, slot = 0;
        if (batch && (batch.kind !== kind || batch.picture !== picture || batch.fragment !== fragment ||
            (batch.contourClips ?? NONE) !== clip.contours)) batch = null;
        if (batch && page) {
            slot = batch.pages.indexOf(page);
            if (slot < 0 && batch.pages.length < PAGE_SLOTS) slot = batch.pages.push(page) - 1;
            if (slot < 0) batch = null;
        }
        if (!batch) {
            slot = 0;
            batch = this.#batch = this.#draw(kind, x0, y0, x1, y1);
            batch.first = this.#itemCount;
            batch.picture = picture;
            batch.fragment = fragment;
            if (page) batch.pages.push(page);
        } else this.#surface.drawn.push(x0, y0, x1, y1);
        const clipped = cuts(clip, x0, y0, x1, y1);
        item[0] = x0;
        item[1] = y0;
        item[2] = x1;
        item[3] = y1;
        item[5] = slot;
        item[6] = clip.first;
        item[7] = clipped ? clip.count : 0;
        const at = 4 * ITEM_WORDS * this.#itemCount;
        this.#items = grown(this.#items, at, item.length);
        this.#items.set(item, at);
        this.#itemCount++;
        batch.count++;
    }
    #draw(kind, x0, y0, x1, y1) {
        const { pass, drawn } = this.#surface;
        const draw = { kind, first: 0, count: 0, pages: [], picture: null, record: null, area: [x0, y0, x1, y1], clips: 0, clipCount: 0, snap: null };
        // An engine that has its contours apart takes the clips to them with each draw.
        if (this.#clip.contours.length) draw.contourClips = this.#clip.contours;
        pass.draws.push(draw);
        drawn.push(x0, y0, x1, y1);
        this.stats.draws++;
        return draw;
    }
    /** A draw of its own for a record, or null if the clip leaves nothing of it. */
    #special(kind, record, x0, y0, x1, y1) {
        const clip = this.#clip;
        x0 = Math.max(Math.floor(x0), clip.x0);
        y0 = Math.max(Math.floor(y0), clip.y0);
        x1 = Math.min(Math.ceil(x1), clip.x1);
        y1 = Math.min(Math.ceil(y1), clip.y1);
        if (!(x0 < x1 && y0 < y1)) return null;
        const draw = this.#draw(kind, x0, y0, x1, y1);
        this.#batch = null;
        draw.record = record;
        if (cuts(clip, x0, y0, x1, y1)) {
            draw.clips = clip.first;
            draw.clipCount = clip.count;
        }
        return draw;
    }
    #hidden(x0, y0, x1, y1) {
        const clip = this.#clip;
        return !(x0 < clip.x1 && y0 < clip.y1 && x1 > clip.x0 && y1 > clip.y0);
    }

    /** Emits the item in the color or paint of `part`, without the pixels at least `hollow` inside if that is not 0. */
    #ink(part, box, page, x0, y0, x1, y1, hollow = 0) {
        const item = this.#item, kind = part.solid ? ITEMS : PAINTED;
        if (part.solid) {
            if (!part.solid.some(v => v > 0)) return;
            item.set(part.solid, 24);
        } else {
            if (part.frame !== this.#frame) {
                part.words = this.#wordCount;
                const { ops, glows } = packPaint(part.paint, box, this.#room);
                part.ops = ops.length;
                part.glows = glows;
                part.frame = this.#frame;
            }
            item[28] = part.words;
            item[29] = part.ops;
            item[30] = +part.glows;
        }
        if (!hollow || x1 - x0 < 2 * hollow + 16 || y1 - y0 < 2 * hollow + 16) {
            this.#emit(kind, page, x0, y0, x1, y1);
            return;
        }
        this.#emit(kind, page, x0, y0, x1, y0 + hollow);
        this.#emit(kind, page, x0, y0 + hollow, x0 + hollow, y1 - hollow);
        this.#emit(kind, page, x1 - hollow, y0 + hollow, x1, y1 - hollow);
        this.#emit(kind, page, x0, y1 - hollow, x1, y1);
    }

    /** Places the sprite in the item, piece by piece, and has `then(page, x0, y0, x1, y1)` finish it. */
    #sprite(sprite, x, y, stretchX, stretchY, cutX, cutY, then) {
        const item = this.#item, before = this.#itemCount;
        for (const piece of sprite.pieces) {
            const left = x + piece.dx, top = y + piece.dy;
            item[4] = sprite.color ? COVER.COLOR : COVER.MASK;
            item[8] = left;
            item[9] = top;
            item[10] = stretchX;
            item[11] = stretchY;
            item[12] = piece.x;
            item[13] = piece.y;
            item[14] = cutX;
            item[15] = cutY;
            then(piece.page, left, top, left + piece.width + stretchX, top + piece.height + stretchY);
        }
        if (this.#itemCount !== before) (this.#surface.pass.resources ??= []).push(sprite);
    }

    // ---- records ----

    #clear(color) {
        const { pass, drawn, clips } = this.#surface, alpha = Math.min(1, Math.max(0, color[3])), item = this.#item;
        const level = v => Math.round(encode(Math.min(1, Math.max(0, v))) * 255) / 255 * alpha;
        const flat = [level(color[0]), level(color[1]), level(color[2]), alpha];
        if (clips.length === 1) {
            pass.draws.length = drawn.length = 0;
            if (pass.resources) pass.resources.length = 0;
            this.#surface.lit = null;
            this.#surface.solid = alpha === 1;
            pass.clear = flat;
            this.#batch = null;
            return;
        }
        // Streams clear before anything else, so this only has to be right for colors without alpha.
        item[4] = COVER.ALL;
        item.set(flat, 24);
        this.#emit(ITEMS, null, 0, 0, this.#width, this.#height);
    }

    /** Opens a clip within the box around `rect`, or anywhere if it is `inverted`. */
    #narrow({ rect: [x, y, w, h], rect, rotation, inverted }) {
        const inner = { ...this.#clip }, dpr = this.#dpr;
        this.#surface.clips.push(inner);
        if (inverted) return inner;
        const [hx, hy] = halfExtent({ rect, rotation }), cx = (x + w / 2) * dpr, cy = (y + h / 2) * dpr;
        // Rounding of the sum must not add a row.
        inner.x0 = Math.max(inner.x0, Math.floor(cx - hx * dpr + EPSILON));
        inner.y0 = Math.max(inner.y0, Math.floor(cy - hy * dpr + EPSILON));
        inner.x1 = Math.min(inner.x1, Math.ceil(cx + hx * dpr - EPSILON));
        inner.y1 = Math.min(inner.y1, Math.ceil(cy + hy * dpr - EPSILON));
        return inner;
    }
    /** Room for one more clip after those of `inner`, which get it in front of them. Returns where. */
    #clipWords(inner, soft) {
        const old = 4 * inner.first, size = 16 * inner.count, { at } = this.#room(size + 16);
        this.#words.copyWithin(at, old, old + size);
        inner.first = at / 4;
        inner.count++;
        inner.soft = [...inner.soft, soft];
        return at + size;
    }

    #pushContourClip(s) {
        const tile = this.#tile(s.contour), inner = this.#narrow(s);
        if (inner.x0 >= inner.x1 || inner.y0 >= inner.y1) return;
        if (tile.page) packContourClip(this.#words, this.#clipWords(inner, null), s, tile, this.#dpr);
        else inner.contours = [...inner.contours, s];
    }

    #pushClip({ rect, radii, exps, rotation, inverted }) {
        const dpr = this.#dpr, [x, y, w, h] = rect;
        const left = x * dpr, top = y * dpr, right = (x + w) * dpr, bottom = (y + h) * dpr;
        const inner = this.#narrow({ rect, rotation, inverted });
        if (!inverted) {
            const whole = v => Math.abs(v - Math.round(v)) < EPSILON;
            if (!rotation && radii.every(r => r <= 0) && whole(left) && whole(top) && whole(right) && whole(bottom)) return;
            // Nothing shows inside, so nothing asks for the words.
            if (inner.x0 >= inner.x1 || inner.y0 >= inner.y1) return;
        }
        const soft = Math.max(...radii, 0) * dpr;
        const to = this.#clipWords(inner, rotation || inverted ? null : [left, top, right, bottom, soft]), out = this.#words;
        out[to] = (left + right) / 2;
        out[to + 1] = (top + bottom) / 2;
        out[to + 2] = (right - left) / 2;
        out[to + 3] = (bottom - top) / 2;
        for (let i = 0; i < 4; i++) {
            out[to + 4 + i] = radii[i] * dpr;
            out[to + 8 + i] = exps[i];
        }
        out[to + 12] = Math.cos(rotation);
        out[to + 13] = Math.sin(rotation);
        out[to + 14] = +!!inverted;
        out[to + 15] = 0;
    }

    /** Whether something stands where it was in the last frame, or appears while nothing else moves. */
    #stands(plan, x, y, w, h) {
        const seen = plan.seen === this.#frame - 1, same = plan.x === x && plan.y === y && plan.w === w && plan.h === h;
        plan.still = seen ? same : this.#calm;
        if (seen && !same) this.#moved++;
        plan.seen = this.#frame;
        plan.x = x;
        plan.y = y;
        plan.w = w;
        plan.h = h;
        return plan.still;
    }

    // Rotation replaces the decoded record and size changes replace its plan. Keep just
    // the previous transform by stream slot. A reordered slot can only affect the choice
    // of rasterizer for one frame, never supply geometry or pixels to another record.
    #transformChanged(i, { rect, rotation, op, geometry }) {
        const pose = this.#poses[i] ??= {};
        // The decoder edits rect in place on resize. A different rect at the same
        // angle can be a new icon after an insertion, so let it start at full quality.
        const resized = pose.rect === rect && (pose.w !== rect[2] || pose.h !== rect[3]);
        const changed = pose.frame === this.#frame - 1 && pose.op === op && pose.geometry === geometry &&
            (resized || pose.rotation !== rotation);
        pose.geometry = geometry;
        pose.rect = rect;
        pose.frame = this.#frame;
        pose.op = op;
        pose.w = rect[2];
        pose.h = rect[3];
        pose.rotation = rotation;
        return changed;
    }

    #shape(s, changing = false, fragment) {
        const { rect } = s, x = rect[0], y = rect[1], w = rect[2], h = rect[3], dpr = this.#dpr;
        let plan = fragment ? s.fragmentPlan : s.plan;
        if (!plan || plan.w !== w || plan.h !== h) {
            plan = planShape(s, !fragment && (plan?.box ?? isBox(s)));
            if (fragment) s.fragmentPlan = plan;
            else s.plan = plan;
        }
        const cx = (x + w / 2) * dpr, cy = (y + h / 2) * dpr, ex = (plan.hx + plan.reach) * dpr, ey = (plan.hy + plan.reach) * dpr;
        if (this.#hidden(cx - ex, cy - ey, cx + ex, cy + ey)) return;
        if (plan.box) {
            this.#box(s, cx, cy);
            return;
        }
        this.#stands(plan, x, y, w, h);
        // Unlike a straight box these need the entire bounding rectangle in the atlas.
        // Keep large ones analytic even at rest, without requesting a settling frame.
        const large = (s.geometry === 1 || s.rotation) && 2 * Math.max(ex, ey) > ICON_SIZE;
        for (const part of plan.parts) {
            if (part.sigma) this.#shadow(s, plan, part);
            else if (fragment && !part.dark && !part.width) this.#analytic(s, part, cx, cy, fragment);
            else if (part.analytic && (large || changing || !plan.still)) {
                this.#analytic(s, part, cx, cy);
                if (!large) this.unsettled = true;
            } else this.#outline(s, plan, part);
        }
    }

    /**
     * Draws the paths from `records[i]` on that touch each other as one sprite in color, and returns
     * whether there were any. The browser keeps the samples of paths that share an edge, so it must
     * not show through between them.
     */
    #icon(records, i) {
        const s = records[i], [x, y] = s.rect, dpr = this.#dpr;
        let { icon } = s;
        if (icon === undefined || (icon && !holds(icon, records, i))) {
            const known = Boolean(icon);
            icon = s.icon = planIcon(records, i, dpr);
            // A gradient that moves within its shape would take a new sprite for every frame.
            if (known && icon?.members.length === 1) {
                this.unsettled = true;
                return false;
            }
        }
        if (!icon) return false;
        for (const part of s.plan.parts) if (part.sigma) this.#shadow(s, s.plan, part);
        const { plan, box: [left, top, width, height] } = icon, still = this.#stands(plan, x, y, width, height);
        const steps = still ? STILL_STEPS : MOVING_STEPS, at = [(x + left) * dpr, (y + top) * dpr].map(v => Math.round(v * steps) / steps);
        const x0 = Math.floor(at[0]), y0 = Math.floor(at[1]), w = Math.ceil(at[0] + width * dpr) - x0, h = Math.ceil(at[1] + height * dpr) - y0;
        if (this.#hidden(x0, y0, x0 + w, y0 + h)) return true;
        if (!still) this.unsettled = true;
        const a = Math.round((at[0] - x0) * STILL_STEPS), b = Math.round((at[1] - y0) * STILL_STEPS);
        if (!plan.sprite?.live || plan.a !== a || plan.b !== b) {
            icon.key ??= iconKey(icon);
            const key = `${icon.key}|${a},${b}`;
            plan.sprite = this.#atlas.find(key) ?? this.#atlas.make(key, w, h, true, (ctx, px, py) => {
                ctx.setTransform(dpr, 0, 0, dpr, px + at[0] - x0 - (x + left) * dpr, py + at[1] - y0 - (y + top) * dpr);
                for (const member of icon.members) paintShape(ctx, { ...member, shadows: [] }, dpr);
            });
            plan.a = a;
            plan.b = b;
        } else this.#atlas.touch(plan.sprite);
        this.#item.fill(1, 24, 28);
        this.#sprite(plan.sprite, x0, y0, 0, 0, ENDLESS, ENDLESS, (page, l, t, r, b) => this.#emit(ITEMS, page, l, t, r, b));
        return true;
    }

    #box(s, cx, cy) {
        const { rect, strokes: [stroke] } = s, color = s.fill?.color ?? TRANSPARENT, dpr = this.#dpr, item = this.#item;
        const hx = rect[2] / 2 * dpr, hy = rect[3] / 2 * dpr, edge = stroke?.paint.color;
        // Match #ink for an empty stroke. RGB can carry light even at zero alpha.
        if (!s.fill && !edge.some(v => v > 0)) return;
        item[4] = COVER.BOX;
        item[8] = cx;
        item[9] = cy;
        item[10] = hx;
        item[11] = hy;
        item[12] = s.radii[0] * dpr;
        item[13] = s.exps[0];
        item[14] = s.geometry;
        item[15] = (stroke?.width ?? 0) * dpr;
        for (let i = 0; i < 3; i++) {
            item[24 + i] = encode(color[i]);
            item[28 + i] = edge ? encode(edge[i]) : 0;
        }
        item[27] = color[3];
        item[31] = edge ? edge[3] : 0;
        this.#emit(ITEMS, null, Math.floor(cx - hx - dpr), Math.floor(cy - hy - dpr), Math.ceil(cx + hx + dpr), Math.ceil(cy + hy + dpr));
    }

    /** An outline that the shader works out. */
    #analytic(s, part, cx, cy, fragment) {
        const { rect, radii, exps, rotation, geometry } = s, dpr = this.#dpr, item = this.#item, { offset } = part;
        const hx = Math.max(0, rect[2] / 2 + offset), hy = Math.max(0, rect[3] / 2 + offset);
        cx += part.dx * dpr;
        cy += part.dy * dpr;
        item[4] = geometry ? COVER.ELLIPSE : COVER.ROUND;
        item[8] = cx;
        item[9] = cy;
        item[10] = hx * dpr;
        item[11] = hy * dpr;
        let round = 0;
        for (let i = 0; i < 4; i++) {
            const r = Math.max(0, Math.min(radii[i] + offset, hx, hy));
            round = Math.max(round, r);
            item[12 + i] = r * dpr;
            item[16 + i] = exps[i];
        }
        item[20] = Math.cos(rotation);
        item[21] = Math.sin(rotation);
        item[22] = part.width / 2 * dpr;
        const [ex, ey] = halfExtent(s), pad = part.reach + Math.max(0, offset);
        const x0 = Math.floor(cx - (ex + pad) * dpr), y0 = Math.floor(cy - (ey + pad) * dpr);
        const x1 = Math.ceil(cx + (ex + pad) * dpr), y1 = Math.ceil(cy + (ey + pad) * dpr);
        if (fragment) {
            if (hx <= 0 || hy <= 0) return;
            const { out, at } = this.#room(fragment.params.length);
            out.set(fragment.params, at);
            item[28] = at / 4;
            this.#emit(ITEMS, null, x0, y0, x1, y1, null, fragment.program);
            return;
        }
        const hollow = part.width && !geometry && !rotation ? Math.ceil((round + pad + part.width) * dpr) + 1 : 0;
        this.#ink(part, rect, null, x0, y0, x1, y1, hollow);
    }

    /** An outline as the browser draws it. A box only needs its corners, and one row and column between. */
    #outline(s, plan, part) {
        const { rect, radii } = s, dpr = this.#dpr, { phase, reach } = part;
        // A large path occupies its entire bounds. Keep one device-pixel phase while
        // translating, then draw the unrounded position once when it stops.
        const largePath = s.geometry === 2 && 4 * plan.hx * plan.hy * dpr * dpr >= ICON_SIZE ** 2;
        const steps = plan.still ? STILL_STEPS : largePath ? 1 : MOVING_STEPS;
        const left = (rect[0] + part.dx) * dpr, top = (rect[1] + part.dy) * dpr;
        const mx = plan.still ? 0 : Math.round(left * steps) / steps - left, my = plan.still ? 0 : Math.round(top * steps) / steps - top;
        if (Math.abs(mx) + Math.abs(my) > (largePath ? 0 : 1 / STILL_STEPS)) this.unsettled = true;
        const right = left + rect[2] * dpr, bottom = top + rect[3] * dpr, pad = (reach + Math.max(0, part.offset)) * dpr;
        const cx = (left + right) / 2 + mx, cy = (top + bottom) / 2 + my;
        const x0 = Math.floor(cx - plan.hx * dpr - pad), y0 = Math.floor(cy - plan.hy * dpr - pad);
        const x1 = Math.ceil(cx + plan.hx * dpr + pad), y1 = Math.ceil(cy + plan.hy * dpr + pad);
        let cut = 0, sx = 0, sy = 0;
        if (!s.geometry && !s.rotation) {
            cut = Math.ceil(Math.max(...radii, 0) * dpr + pad + part.width * dpr) + 2;
            if (2 * cut + 1 <= SCRATCH_HEIGHT) {
                sx = Math.max(0, x1 - x0 - 2 * cut - 1);
                sy = Math.max(0, y1 - y0 - 2 * cut - 1);
            }
        }
        const at = v => Math.round(v * STILL_STEPS), width = x1 - x0 - sx, height = y1 - y0 - sy;
        const a = at(left + mx - x0), b = at(top + my - y0), c = at(right + mx - x1), d = at(bottom + my - y1);
        let { sprite } = part;
        if (!sprite?.live || phase[0] !== a || phase[1] !== b || phase[2] !== c || phase[3] !== d || phase[4] !== width || phase[5] !== height) {
            const key = `${outlineKey(s, plan)}|${partKey(part)}|${width}x${height}|${a},${b},${c},${d}`;
            sprite = this.#atlas.find(key) ?? this.#atlas.make(key, width, height, false, (ctx, x, y) => {
                ctx.setTransform(dpr, 0, 0, dpr, x - x0, y - y0);
                drawPart(ctx, { ...s, rect: [rect[0] + part.dx + mx / dpr, rect[1] + part.dy + my / dpr, rect[2] - sx / dpr, rect[3] - sy / dpr] }, part);
            });
            part.sprite = sprite;
            phase.set([a, b, c, d, width, height]);
        } else this.#atlas.touch(sprite);
        const hollow = part.width && cut ? cut : 0;
        this.#sprite(sprite, x0, y0, sx, sy, sx ? cut : ENDLESS, sy ? cut : ENDLESS, (page, l, t, r, b) =>
            this.#ink(part, rect, page, l, t, r, b, hollow));
    }

    /** A blurred outline, drawn small and once for all places and sizes of a box that has room for it. */
    #shadow(s, plan, part) {
        const { rect, radii } = s, dpr = this.#dpr, item = this.#item, { offset: spread } = part;
        const scale = Math.min(1, SHADOW_SIGMA / (part.sigma * dpr)), k = dpr * scale, sigma = part.sigma * k;
        const pad = Math.ceil(3 * sigma) + 2, free = !s.geometry && !s.rotation;
        // Texels of a side that its corners reach, with the blur on both sides of them.
        const corner = Math.ceil((Math.max(...radii, 0) + Math.max(0, spread)) * k) + 2 * pad;
        const across = 2 * (plan.hx + spread) * k, down = 2 * (plan.hy + spread) * k;
        if (across <= 0 || down <= 0) return;
        const sx = free && across + 2 * pad > 2 * corner + 1, sy = free && down + 2 * pad > 2 * corner + 1;
        const width = sx ? 2 * corner + 1 : Math.ceil(across + 2 * pad), height = sy ? 2 * corner + 1 : Math.ceil(down + 2 * pad);
        const w = sx ? width - 2 * pad : across, h = sy ? height - 2 * pad : down;
        let { sprite } = part;
        if (!sprite?.live || part.phase[0] !== Math.round(w * 64) || part.phase[1] !== Math.round(h * 64)) {
            const key = `${outlineKey(s, plan)}|${partKey(part)}|${w.toFixed(2)}|${h.toFixed(2)}`;
            sprite = this.#atlas.find(key) ?? this.#atlas.make(key, width, height, false, (ctx, x, y) => {
                // The box of the shape that has this size once it is spread, in the middle of the sprite.
                const bw = free ? w / k - 2 * spread : rect[2], bh = free ? h / k - 2 * spread : rect[3];
                drawShadow(ctx, { ...s, rect: [-bw / 2, -bh / 2, bw, bh] }, spread, sigma, k, x + pad + w / 2, y + pad + h / 2);
            });
            part.sprite = sprite;
            part.phase[0] = Math.round(w * 64);
            part.phase[1] = Math.round(h * 64);
        } else this.#atlas.touch(sprite);
        // Corner of the sprite on the page.
        const x = (rect[0] + rect[2] / 2 + part.dx) * dpr - (across / 2 + pad) / scale;
        const y = (rect[1] + rect[3] / 2 + part.dy) * dpr - (down / 2 + pad) / scale;
        this.#sprite(sprite, x, y, across - w, down - h, corner, corner, page => {
            item[4] = COVER.SMOOTH;
            item[16] = scale;
            item[17] = width;
            item[18] = height;
            this.#ink(part, rect, page, Math.floor(x), Math.floor(y),
                Math.ceil(x + (across + 2 * pad) / scale), Math.ceil(y + (down + 2 * pad) / scale));
        });
    }

    #text(run) {
        const dpr = this.#dpr, pad = run.font.size || 0, { lines } = run;
        run.part ??= { paint: run.paint, solid: run.paint && solidOf(run.paint), words: 0, frame: -1, ops: 0, glows: false };
        if (!run.paint || (!lines.length && !run.glyphs.length)) return;
        if (run.rotation || run.glyphs.length) {
            this.#stamp(run);
            return;
        }
        if (this.#hidden((run.x - pad) * dpr, (run.y - pad) * dpr, (run.x + run.width + pad) * dpr, (run.y + run.height + pad) * dpr)) return;
        const box = [run.x, run.y, run.width, run.height];
        for (const line of lines) {
            let { sprite } = line;
            if (!sprite?.live) sprite = line.sprite = this.#line(run, line);
            else this.#atlas.touch(sprite);
            const x = Math.round((run.x + line.x) * dpr) + sprite.left, y = Math.round((run.y + line.baseline) * dpr) + sprite.top;
            if (sprite.color) this.#item.fill(1, 24, 28);
            this.#sprite(sprite, x, y, 0, 0, ENDLESS, ENDLESS, (page, l, t, r, b) => {
                if (sprite.color) this.#emit(ITEMS, page, l, t, r, b);
                else this.#ink(run.part, box, page, l, t, r, b);
            });
        }
    }

    /** The sprite of one line. Unrotated text is always at whole pixels, so there is one for all places. */
    #line({ font, paint }, { text }) {
        const dpr = this.#dpr, colored = EMOJI.test(text) && paint.kind === 1;
        const style = paint.kind !== 1 ? GRAY : cssOf(paint.color, colored ? paint.color[3] : 1);
        const face = fontCss(font), key = `${face}|${font.spacing}|${style}|${text}`, known = this.#atlas.find(key);
        if (known) return known;
        const [left, top, right, bottom] = lineBounds(this.#atlas.context, font, text, dpr, face);
        const sprite = this.#atlas.make(key, right - left, bottom - top, colored, (ctx, x, y) => {
            ctx.setTransform(dpr, 0, 0, dpr, x - left, y - top);
            ctx.fillStyle = style;
            setFont(ctx, font, face);
            ctx.fillText(text, 0, 0);
        });
        sprite.left = left;
        sprite.top = top;
        return sprite;
    }

    /** A run that is turned, or made of uploaded glyphs, as one sprite. */
    #stamp(run) {
        const dpr = this.#dpr, pad = run.font.size || 0, box = inkBox(run), still = this.#stands(run.plan ??= { w: 0, h: 0, x: 0, y: 0, seen: -2 }, run.x, run.y, 0, 0);
        const c = Math.cos(run.rotation), s = Math.sin(run.rotation), steps = still ? STILL_STEPS : MOVING_STEPS;
        const left = run.x * dpr, top = run.y * dpr, mx = Math.round(left * steps) / steps - left, my = Math.round(top * steps) / steps - top;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const px of [box[0] - pad, box[0] + box[2] + pad]) for (const py of [box[1] - pad, box[1] + box[3] + pad]) {
            const dx = px - run.x, dy = py - run.y, x = (run.x + c * dx - s * dy) * dpr + mx, y = (run.y + s * dx + c * dy) * dpr + my;
            x0 = Math.min(x0, x);
            y0 = Math.min(y0, y);
            x1 = Math.max(x1, x);
            y1 = Math.max(y1, y);
        }
        if (this.#hidden(x0, y0, x1, y1)) return;
        if (!still) this.unsettled = true;
        x0 = Math.floor(x0);
        y0 = Math.floor(y0);
        const width = Math.ceil(x1) - x0, height = Math.ceil(y1) - y0, solid = run.paint.kind === 1;
        run.key ??= JSON.stringify([run.rotation, run.font, run.lines, run.glyphs], (name, v) => typeof v === "bigint" ? `${v}` : name === "sprite" ? undefined : v);
        const style = solid ? cssOf(run.paint.color, 1) : GRAY;
        const key = `${run.key}|${style}|${this.#media.revision}|${Math.round((left + mx - x0) * STILL_STEPS)},${Math.round((top + my - y0) * STILL_STEPS)}`;
        const sprite = this.#atlas.find(key) ?? this.#atlas.make(key, width, height, false, (ctx, x, y) => {
            ctx.setTransform(dpr, 0, 0, dpr, x - x0, y - y0);
            ctx.fillStyle = style;
            inkRun(ctx, { ...run, x: run.x + mx / dpr, y: run.y + my / dpr }, canvases(this.#media.glyphs), dpr);
        });
        this.#sprite(sprite, x0, y0, 0, 0, ENDLESS, ENDLESS, (page, l, t, r, b) => this.#ink(run.part, box, page, l, t, r, b));
    }

    #quads(s) {
        const [x, y, w, h] = s.bounds, dpr = this.#dpr, batch = this.#batches.get(s.id), item = this.#item;
        // Stale instances would show the wrong picture.
        if (batch?.revision !== s.revision || this.#hidden(x * dpr, y * dpr, (x + w) * dpr, (y + h) * dpr)) return;
        const [r, g, b, a] = s.groutColor;
        if (a > 0) {
            item[4] = COVER.BOX;
            item.set([(x + w / 2) * dpr, (y + h / 2) * dpr, w / 2 * dpr, h / 2 * dpr, 0, 2, 0, 0], 8);
            item.set([encode(r), encode(g), encode(b), a, 0, 0, 0, 0], 24);
            this.#emit(ITEMS, null, Math.floor(x * dpr), Math.floor(y * dpr), Math.ceil((x + w) * dpr), Math.ceil((y + h) * dpr));
        }
        if (batch.count) this.#special(QUADS, s, x * dpr, y * dpr, (x + w) * dpr, (y + h) * dpr);
    }

    /**
     * The picture that the glass `s` looks at: what `source` shows, or what is below it. `pass` is the one
     * to look in front of, or else the last one that starts after everything this glass can see. Glass
     * that sees the same place shares one picture, and surfaces `near` each other one of all their places:
     * nothing that a pass draws shows in its pictures.
     */
    #look(s, source, pass, near = false) {
        const behind = Boolean(pass && !source);
        const dpr = this.#dpr, { x, y, width, height } = backdropCrop(s, this.#width, this.#height, dpr);
        const { reduction, sigma } = blurLevel(s.sigma * dpr);
        if (!pass) {
            // Glass that looks past everything drawn in this pass can look before it starts. Until a
            // surface is cleared it still has what someone else drew.
            if (!source && (this.#surface.pass.clear || this.#covered(s))) this.#next();
            pass = this.#surface.pass;
        }
        const from = source ?? this.#surface.target;
        for (const snap of pass.snaps) {
            if (snap.source !== from || snap.reduction !== reduction || snap.sigma !== sigma) continue;
            const left = Math.min(x, snap.x), top = Math.min(y, snap.y);
            const w = Math.max(x + width, snap.x + snap.width) - left, h = Math.max(y + height, snap.y + snap.height) - top;
            const same = left === x && top === y && w === width && h === height && w === snap.width && h === snap.height;
            if (!same && !(near && w * h <= snap.width * snap.height + width * height + SHARED_PIXELS)) continue;
            snap.x = left;
            snap.y = top;
            snap.width = w;
            snap.height = h;
            snap.behind &&= behind;
            return snap;
        }
        const snap = { source: from, x, y, width, height, reduction, sigma, behind };
        pass.snaps.push(snap);
        return snap;
    }
    /** Whether something in this pass was drawn where the glass `s` looks. Past the page it sees the edge. */
    #covered(s) {
        const { drawn } = this.#surface, reach = backdropReach(s, this.#dpr);
        if (!reach) return drawn.length > 0;
        const { x, y, width, height } = reach;
        return overlaps(drawn, Math.min(x, this.#width - 1), Math.min(y, this.#height - 1),
            Math.max(x + width, 1), Math.max(y + height, 1));
    }
    /** Whether any of the box, in logical pixels, can be seen. */
    #shows([left, top, w, h]) {
        const dpr = this.#dpr;
        return !this.#hidden(left * dpr, top * dpr, (left + w) * dpr, (top + h) * dpr);
    }
    #marks(kind, record, [left, top, w, h]) {
        const dpr = this.#dpr;
        return this.#special(kind, record, left * dpr, top * dpr, (left + w) * dpr, (top + h) * dpr);
    }

    /** Glass over what `source` shows, or over what is below it. `pass` is the one to look in front of. */
    #glass(s, source, pass, changing = false) {
        const box = around(s, 1);
        if (!this.#shows(box)) return;
        this.#reduce(missingEffect(s, true));
        const snap = this.#look(s, source, pass), draw = this.#marks(GLASS, s, box);
        if (draw) draw.snap = snap;
        s.overlay ??= shapeOf(s, { strokes: s.border ? [s.border] : [], fill: s.tint[3] > 0 ? { kind: 1, color: s.tint } : null });
        s.overlay.plan ??= planShape(s.overlay, false);
        if (s.overlay.plan.parts.length) this.#shape(s.overlay, changing);
    }

    /**
     * A surface over what `source` shows, or over what is below it. Glass looks first, so that it never
     * sees the shadow and the light of its own that go around it. `glow` tells that `source` has light
     * besides its colors.
     */
    #material(s, source, pass, glow = null, changing = false) {
        const { glass, medium, strokes, shadows, geometry, contour } = s, m = s.material, layered = Boolean(this.#surface.target);
        const face = around(s, 1), seen = this.#shows(face), reach = shadowReach(s) + 1;
        const lens = s.lens ??= glass && { ...shapeOf(s), ...glass, op: BACKDROP, lights: s.lights, tint: [0, 0, 0, 0], border: null,
            profile: m[0], bezel: m[1], gloss: m[3], easePx: m[9] };
        const snap = glass && seen ? this.#look(lens, source, pass, true) : null;
        if (glass && seen) this.#reduce(missingEffect(lens, true));

        if (s.spills.some(({ slots }) => slots[11] > 0 && (slots[8] || slots[9] || slots[10])))
            this.#light(s, around(s, lightReach(s) + 1));
        // Below a face that lets something through, a shadow is only there around it.
        const solid = glass ? this.#surface.solid : s.fill && solidOf(s.fill)?.[3] >= 1, marked = contour || (geometry === 1 && !solid);
        if (shadows.length && !marked && this.#shows(around(s, reach))) {
            s.under ??= shapeOf(s, { shadows });
            if (!solid) this.#pushClip({ ...s.under, inverted: 1 });
            this.#shape(s.under, changing);
            if (!solid) this.#surface.clips.pop();
        }

        // The floor of a recess is dark even without a light.
        const lit = m && (s.lights.length || m[4] !== 1 || m[8] > 0);
        if (!contour && !glass && !medium && !lit && !(marked && shadows.length)) {
            s.over ??= shapeOf(s, { fill: s.fill, strokes });
            if (seen) this.#shape(s.over, changing);
            return;
        }
        // Clear glass that only bends and shines is that of backdrops, whose shader does less.
        if (snap && !geometry && !medium && !glow && !layered && m[6] === 1 && !m[7] && !m[10] && m[0] < 8 && m[2] === glass.thickness &&
            (m[1] > 0 || !s.lights.length) && glass.transmission[0] === 1 && glass.transmission[1] === 1 && glass.transmission[2] === 1) {
            const draw = this.#marks(GLASS, lens, face);
            if (draw) draw.snap = snap;
            s.over ??= shapeOf(s, { fill: s.fill, strokes });
            if (s.fill || strokes.length) this.#shape(s.over, changing);
            return;
        }
        const draw = this.#marks(SURFACE, s, marked ? around(s, Math.max(reach, strokeReach(s) + 1)) : face);
        if (draw) {
            draw.snap = snap;
            this.#surfaceWords(draw, s.flags, s.fill, s.lights, []);
            if (marked) draw.shadows = shadows;
            if (contour) draw.strokes = strokes.filter(({ width, edges, paint }) => width > 0 && edges && paint)
                .map(({ width, offset, paint }) => ({ detail: [width, offset, 15, 0], ink: [...this.#brush(paint, s.rect), 0, 0] }));
            if (layered && glass) this.#glows(draw.area);
        }
        if (contour || !strokes.length) return;
        s.over ??= shapeOf(s, { strokes });
        this.#shape(s.over, changing);
    }

    /** The light that a surface throws around it. All light of a pass that nothing covers in between goes at once. */
    #light(s, box) {
        const surface = this.#surface, { pass, drawn } = surface, batch = this.#batch, from = drawn.length;
        const draw = this.#marks(SURFACE, s, box);
        if (!draw) return;
        this.#surfaceWords(draw, 0, null, [], s.spills);
        this.#glows(draw.area);
        const lit = surface.lit, [x0, y0, x1, y1] = draw.area;
        if (lit && !overlaps(drawn, x0, y0, x1, y1, lit.drawn, from)) {
            // Sums have no order, so light over other light can go along.
            pass.draws.splice(lit.draws++, 0, pass.draws.pop());
            drawn.length = from;
            drawn.splice(lit.drawn, 0, x0, y0, x1, y1);
            lit.drawn += 4;
            this.#batch = batch;
        } else surface.lit = { draws: pass.draws.length, drawn: drawn.length };
    }
    /** Notes that a layer has light in `area` that its alpha does not tell. */
    #glows([x0, y0, x1, y1]) {
        const surface = this.#surface, old = surface.glow;
        if (!surface.target) return;
        surface.glow = old ? [Math.min(old[0], x0), Math.min(old[1], y0), Math.max(old[2], x1), Math.max(old[3], y1)] : [x0, y0, x1, y1];
    }
    /** Where the words of a paint are, and how many operations it has. */
    #brush(paint, rect) {
        if (!paint) return [0, 0];
        const first = this.#wordCount;
        return [first, packPaint(paint, rect, this.#room).ops.length];
    }
    /** Writes the words of a surface for `draw`. */
    #surfaceWords(draw, flags, fill, lights, spills) {
        const s = draw.record, first = this.#wordCount, direct = first + SURFACE_WORDS, spilt = direct + lights.length * LIGHT_WORDS;
        this.#room(4 * (SURFACE_WORDS + lights.length * LIGHT_WORDS + spills.length * SPILL_WORDS));
        const paint = this.#brush(fill, s.rect), tints = spills.map(it => this.#brush(it.paint, s.rect)), out = this.#words;
        lights.forEach((slots, i) => out.set(slots, 4 * (direct + i * LIGHT_WORDS)));
        spills.forEach(({ slots }, i) => {
            out.set(slots, 4 * (spilt + i * SPILL_WORDS));
            out.set([...tints[i], 0, 0], 4 * (spilt + i * SPILL_WORDS + 4));
        });
        const outer = s.contour && this.#tile(s.contour), inner = s.medium?.inner && this.#tile(s.medium.inner), { snap } = draw;
        if (outer || inner) (this.#surface.pass.resources ??= []).push(outer, inner);
        packSurface(out, first, flags === s.flags ? s : { ...s, flags }, {
            write: draw.area, read: snap && [snap.x, snap.y, snap.x + snap.width, snap.y + snap.height],
            uv: outer?.uv, page: outer ? 0 : -1, innerPage: inner ? 0 : -1, scale: outer?.scale, innerScale: inner?.scale,
            lights: [lights.length && direct, lights.length, spills.length && spilt, spills.length],
            paint: [...paint, draw.clips, draw.clipCount], dpr: this.#dpr,
        });
        draw.first = first;
    }

    /** Words of a paint that shows a picture, whose `rect` is turned about its middle. */
    #picture({ rect: [x, y, w, h], uv, rotation = 0 }, opacity, exact) {
        const { out, at } = this.#room(16), item = this.#item;
        out.set([PAINT.PICTURE, 0, opacity, 1, x + w / 2, y + h / 2, Math.cos(rotation), Math.sin(rotation), ...uv, 1 / w, 1 / h, +exact, 0], at);
        item[28] = at / 4;
        item[29] = 1;
        item[30] = 0;
    }

    #image(s) {
        const image = this.#media.images.get(s.key), dpr = this.#dpr, item = this.#item, [x, y, w, h] = s.rect;
        if (!image || !(w > 0 && h > 0)) return;
        const [hx, hy] = halfExtent(s), cx = (x + w / 2) * dpr, cy = (y + h / 2) * dpr, ex = hx * dpr + 1, ey = hy * dpr + 1;
        if (this.#hidden(cx - ex, cy - ey, cx + ex, cy + ey)) return;
        image.picture ??= this.#engine.createPicture(image.image.width, image.image.height, premultiply(image.image.data));
        this.#picture(s, 1, false);
        item[4] = COVER.ROUND;
        item.set([cx, cy, w / 2 * dpr, h / 2 * dpr, 0, 0, 0, 0, 2, 2, 2, 2, Math.cos(s.rotation), Math.sin(s.rotation), 0, 0], 8);
        this.#emit(PAINTED, null, Math.floor(cx - ex), Math.floor(cy - ey), Math.ceil(cx + ex), Math.ceil(cy + ey), image.picture);
    }

    /** Puts a finished layer on the one below. The light that it has besides in `glow` is added after it. */
    #layer({ opacity, masks }, target, glow) {
        const dpr = this.#dpr, width = this.#width, height = this.#height, alpha = Math.min(1, Math.max(0, opacity));
        if (!alpha) return;
        if (!this.#engine.capabilities?.emission) glow = null;
        this.#picture({ rect: [0, 0, width / dpr, height / dpr], uv: [0, 0, 1, 1] }, alpha, true);
        if (!masks.length) {
            this.#item[4] = COVER.ALL;
            this.#emit(PAINTED, null, 0, 0, width, height, target);
            if (glow) this.#emission(null, glow, target);
            return;
        }
        const box = maskBounds(masks, width, height, dpr), { key, left, top, right, bottom } = box;
        let image = null;
        const sprite = this.#atlas.find(key) ?? this.#atlas.make(key, right - left, bottom - top, false, (ctx, x, y) => {
            image ??= maskImage(masks, this.#media.images, box, dpr);
            ctx.resetTransform();
            ctx.drawImage(image, x, y);
        });
        this.#sprite(sprite, left, top, 0, 0, ENDLESS, ENDLESS, (page, l, t, r, b) => this.#emit(PAINTED, page, l, t, r, b, target));
        // Light past the mask goes by the closest pixel of it, so the pieces at its edges have no end there.
        if (glow) this.#sprite(sprite, left, top, 0, 0, ENDLESS, ENDLESS, (page, l, t, r, b) => {
            this.#item[10] = r - l;
            this.#item[11] = b - t;
            this.#emission(page, [l > left ? Math.max(l, glow[0]) : glow[0], t > top ? Math.max(t, glow[1]) : glow[1],
                r < right ? Math.min(r, glow[2]) : glow[2], b < bottom ? Math.min(b, glow[3]) : glow[3]], target);
        });
    }
    /** Adds the light of a layer with the item that was put together. */
    #emission(page, [x0, y0, x1, y1], target) {
        if (x0 >= x1 || y0 >= y1) return;
        this.#batch = null;
        this.#emit(EMISSION, page, x0, y0, x1, y1, target);
        this.#batch = null;
        this.#glows([x0, y0, x1, y1]);
    }
}

const EPSILON = 1 / 256, ENDLESS = 1 << 20;
const SHARP = [0, 0, 0, 0], ROUND_EXPS = [2, 2, 2, 2], NONE = [];
/** Pixels that a picture for several glasses may have over those that they look at. */
const SHARED_PIXELS = 4096;

/** A shape with the outline of `s`, which moves along with it. */
const shapeOf = ({ rect, radii, exps, rotation, geometry }, more) =>
    ({ op: SHAPE, rect, radii, exps, rotation, geometry, start: 0, sweep: 2 * Math.PI, cap: 0,
        fill: null, strokes: [], shadows: [], ...more });

/** `array`, or a longer copy of it with room for `more` floats after `used`. */
function grown(array, used, more) {
    if (used + more <= array.length) return array;
    const larger = new Float32Array(Math.max(2 * array.length, used + more));
    larger.set(array);
    return larger;
}

/** Whether a clip changes any of the pixels inside of its box. */
function cuts({ soft }, x0, y0, x1, y1) {
    return soft.some(edge => {
        if (!edge) return true;
        const [left, top, right, bottom, r] = edge;
        if (x0 < left - EPSILON || y0 < top - EPSILON || x1 > right + EPSILON || y1 > bottom + EPSILON) return true;
        return r > 0 && (x0 < left + r || x1 > right - r) && (y0 < top + r || y1 > bottom - r);
    });
}

function overlaps(rects, x0, y0, x1, y1, from = 0, to = rects.length) {
    for (let i = from; i < to; i += 4)
        if (rects[i] < x1 && rects[i + 2] > x0 && rects[i + 1] < y1 && rects[i + 3] > y0) return true;
    return false;
}

const saidBy = ({ lines }) => lines.reduce((all, { text, baseline }, i) =>
    all + (i && baseline !== lines[i - 1].baseline ? " " : "") + text, "");

/** Canvases of the uploads in `map`, by key. */
const canvases = map => ({ get: key => map.get(key)?.canvas });

function premultiply(data) {
    const out = new Uint8Array(data);
    for (let i = 0; i < out.length; i += 4) for (let c = 0; c < 3; c++) out[i + c] = Math.round(out[i + c] * out[i + 3] / 255);
    return out;
}

/** Fills or strokes a part of `s` in black, for its coverage. */
function drawPart(ctx, s, { offset, width, edges }) {
    strokeStyle(ctx, s);
    ctx.fillStyle = ctx.strokeStyle = "#000";
    if (edges !== 15) clipToEdges(ctx, s, { edges, width, offset });
    trace(ctx, s, offset);
    if (width) {
        ctx.lineWidth = width;
        ctx.stroke();
    } else ctx.fill(s.evenOdd ? "evenodd" : "nonzero");
}

/** Draws the shadow of `s`, blurred by `sigma` pixels, with the origin at `x`, `y`. */
function drawShadow(ctx, s, spread, sigma, scale, x, y) {
    const filters = "filter" in ctx, away = filters ? 0 : 2 * SCRATCH_WIDTH;
    ctx.fillStyle = "#000";
    if (filters) ctx.filter = `blur(${sigma}px)`;
    else {
        // The shadow alone, of a shape that is off the canvas.
        ctx.shadowColor = "#000";
        ctx.shadowBlur = 2 * sigma;
        ctx.shadowOffsetX = away;
    }
    ctx.setTransform(scale, 0, 0, scale, x - away, y);
    trace(ctx, s, spread);
    ctx.fill(s.evenOdd ? "evenodd" : "nonzero");
}

const MAX_CACHED_MASKS = 16;

/**
 * What draws, by name, in the order that "auto" tries them. Each gets a canvas of its own to find out
 * whether the browser can do it, and resolves to `{ resident(canvas), blitting(), dispose() }`: an
 * engine on the canvas that is given, or null if its context is not to be had, and a driver on the
 * first canvas. A page may be served without WebGL.
 */
const openers = {
    webgpu: openWebGpu,
    async webgl2(target, events) {
        let driver;
        try { driver = await import("./mosaic_webgl.js"); } catch { return null; }
        return driver.openWebGl(target, events);
    },
};

/** What `open` makes, or null if it fails. */
async function attempt(open) {
    try { return await open(); }
    catch (error) {
        console.warn(`A Mosaic GPU driver failed: ${error?.message ?? error}`);
        return null;
    }
}

/** Milliseconds that a lost WebGL context has to come back before something else draws. */
const RESTORE_TIME = 3000;

/**
 * `forceBackend` is "auto", "webgpu", "webgl2" or "canvas". Whatever is not there leaves the
 * canvas to draw alone. `initGpu` replaces the drivers of this package. `onReduced` gets a sentence
 * for every effect that this browser has to leave out, once each. `onRestore` is called when a lost
 * GPU was replaced, by the canvas if need be, and the batches have to be uploaded again. A canvas
 * keeps its first kind of context for good, so `onCanvas` gets the one that took its place when
 * another kind has to go on.
 */
export async function createRenderer(canvas, {
    onReduced = () => {}, initGpu, forceBackend = "auto", onRestore = () => {}, onCanvas = () => {}, fragments = [],
} = {}) {
    if (!["auto", "canvas", ...Object.keys(openers)].includes(forceBackend))
        throw new TypeError(`Unknown Mosaic backend ${forceBackend}`);
    const ids = new Set();
    const entries = fragments.map(({ id, name, wgsl, glsl }) => {
        if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || ids.has(id))
            throw new TypeError(`Invalid or duplicate Mosaic fragment ID ${id}`);
        ids.add(id);
        return { id, name, wgsl, glsl };
    });
    const reduced = new Set(), media = { images: new Map(), glyphs: new Map(), contours: new Map(), revision: 0 };
    function reduce(message) {
        if (!message || reduced.has(message)) return;
        reduced.add(message);
        onReduced(message);
    }
    const kinds = forceBackend === "canvas" || initGpu ? [] : forceBackend === "auto" ? Object.keys(openers) : [forceBackend];
    const compositor = new Compositor(media, reduce);
    let painter = null, disposed = false, timer = 0;
    /** Whether the visible canvas is bound to an engine of ours. */
    let taken = false;

    /** Puts a fresh canvas in place of one that is bound to a context of no more use. */
    function swap() {
        if (!canvas.parentNode || !canvas.cloneNode) return false;
        const fresh = canvas.cloneNode(false), focused = document.activeElement === canvas;
        canvas.replaceWith(fresh);
        if (focused) fresh.focus({ preventScroll: true });
        canvas = fresh;
        onCanvas(fresh);
        return true;
    }
    async function connect() {
        const events = {
            // WebGL gets its context back, and all that was in it is gone. WebGPU needs a new device.
            onLost(engine) {
                if (disposed || engine !== compositor.engine) return;
                if (engine.kind === "webgpu") void recover();
                else timer = setTimeout(() => void recover(), RESTORE_TIME);
            },
            async onRestored(engine) {
                if (disposed || engine !== compositor.engine) return;
                clearTimeout(timer);
                compositor.engine = engine;
                if (entries.length) await compositor.prepareFragments(entries);
                if (!disposed && engine === compositor.engine && !engine.isLost()) onRestore();
            },
        };
        let drivers = null;
        for (const kind of kinds) {
            // Finding out must not cost the visible canvas, which only ever has one kind of context.
            const found = await attempt(() => openers[kind](newCanvas(1, 1), events));
            if (disposed) { found?.dispose(); return; }
            if (!found) continue;
            const engine = found.resident(canvas) ?? (taken && swap() ? found.resident(canvas) : null);
            taken ||= Boolean(engine);
            compositor.engine = engine;
            if (engine) {
                if (entries.length) await compositor.prepareFragments(entries);
                return;
            }
            // Someone else has the canvas. A driver can still help the context that it has.
            if (canvas.getContext("2d")) {
                drivers = blitters(found);
                break;
            }
            found.dispose();
        }
        compositor.engine = null;
        if (initGpu && forceBackend !== "canvas") drivers = async onLost => {
            const target = newCanvas(1, 1), backend = await initGpu(target, onLost);
            // Drivers from elsewhere may tell pictures apart by their stamp alone.
            return backend && { backend, canvas: target, crops: Boolean(backend.capabilities?.croppedBackdrops) };
        };
        else if (!drivers && !["auto", "canvas"].includes(forceBackend)) reduce(`The ${forceBackend} renderer is not available here.`);
        const context = canvas.getContext("2d") ?? (swap() ? canvas.getContext("2d") : null);
        if (!context) return;
        painter = createPainter(canvas, context, media, reduce, drivers, onRestore);
        await painter.ready;
    }
    /** Drivers of this package that draw on canvases of their own, the one of `found` first. */
    const blitters = found => async onLost => {
        for (const kind of kinds) {
            const next = found ?? await openers[kind](newCanvas(1, 1), {}), backend = await next?.blitting(onLost);
            found = null;
            if (backend) return { backend, canvas: backend.canvas, crops: true };
        }
        return null;
    };
    async function recover() {
        const old = compositor.engine;
        if (!old || disposed) return;
        old.dispose();
        await connect();
        if (!disposed) onRestore();
    }
    await connect();
    return {
        /** Draws a frame, and returns its texts in the order that they were painted. */
        draw(words, pool, pixels, dpr) {
            if (painter) return painter.draw(words, pool, pixels, dpr);
            return compositor.draw(words, pool, pixels, canvas.width, canvas.height, dpr);
        },
        /**
         * Call before `draw`. If the frame brings contours that the GPU takes as distances, gets them from
         * `build(upload, scale, padding)` and returns true. The words may have moved then.
         */
        prepareContours(words, pool, dpr, build) {
            const able = painter ? painter.capabilities : compositor.engine?.capabilities;
            return Boolean(able?.contours) && buildContours(media, words, pool, dpr, build);
        },
        get kind() { return painter ? painter.kind : compositor.engine?.kind ?? "canvas2d"; },
        get canvas() { return canvas; },
        /** Whether another frame of the same content would show it better. */
        get unsettled() { return !painter && compositor.unsettled; },
        /** What was done so far, for tests and measurements. */
        get stats() { return { ...compositor.stats, ...compositor.engine?.stats }; },
        /** Text that was drawn may look different now. */
        fontsChanged() { compositor.refresh(); },
        destroy() {
            disposed = true;
            clearTimeout(timer);
            compositor.engine?.dispose();
            painter?.dispose();
        },
    };
}

/**
 * Draws on a 2D canvas, and copies from the canvas of a driver what the context cannot draw. `open`
 * makes a driver, as `{ backend, canvas, crops }`, or null. It gets a function to call on a loss.
 */
function createPainter(canvas, root, media, reduce, open, onRestore) {
    const { images } = media, glyphs = canvases(media.glyphs), masks = new Map(), decoder = new FrameDecoder();
    let gpuCanvas, gpu = null, crops = false, disposed = false, stamp = 0;
    /** Batches for the canvas to draw. A GPU that draws them keeps its own. */
    const batches = new Map();
    /** The distances of contours that the GPU has, by id. */
    const tiles = new Map();
    async function connect() {
        const made = open && await attempt(() => open(recover));
        if (!made) return;
        if (disposed) {
            made.backend.dispose();
            return;
        }
        gpu = checkBackend(made.backend);
        ({ canvas: gpuCanvas, crops } = made);
    }
    async function recover() {
        if (!gpu || disposed) return;
        const previous = gpu;
        gpu = null;
        previous.dispose();
        tiles.clear();
        await connect();
        batches.clear();
        if (!disposed) onRestore();
    }

    function surface(dpr) {
        const ctx = newCanvas(canvas.width, canvas.height).getContext("2d");
        ctx.scale(dpr, dpr);
        return ctx;
    }
    const blit = (ctx, source, dpr) => ctx.drawImage(source, 0, 0, source.width / dpr, source.height / dpr);

    /** Canvas with the alpha that `list` leaves, and its place in device pixels. */
    function maskCanvas(list, dpr) {
        const box = maskBounds(list, canvas.width, canvas.height, dpr), { key, left, top } = box;
        const made = masks.get(key) ?? { canvas: maskImage(list, images, box, dpr), left, top };
        masks.delete(key);
        masks.set(key, made);
        if (masks.size > MAX_CACHED_MASKS) masks.delete(masks.keys().next().value);
        return made;
    }

    function drawImage(ctx, s) {
        const image = images.get(s.key)?.canvas;
        if (!image) return;
        const [u, v, w, h] = s.uv;
        ctx.save();
        turn(ctx, s);
        ctx.drawImage(image, u * image.width, v * image.height, w * image.width, h * image.height, ...s.rect);
        ctx.restore();
    }

    /** Blurs `source` inside of the outline, moved and scaled like the glass would. */
    function blurOnly(ctx, s, source, dpr) {
        const [x, y, w, h] = s.rect, cx = x + w / 2, cy = y + h / 2, scale = Math.max(s.scale, 0.05);
        ctx.save();
        trace(ctx, s);
        ctx.clip();
        ctx.translate(cx + s.translate[0], cy + s.translate[1]);
        ctx.scale(scale, scale);
        ctx.translate(-cx, -cy);
        if (s.sigma > 0) ctx.filter = `blur(${s.sigma * scale * dpr}px)`;
        blit(ctx, source, dpr);
        ctx.restore();
    }

    function draw(words, pool, pixels, dpr) {
        const w = canvas.width / dpr, h = canvas.height / dpr;
        if (gpu?.isLost()) void recover();
        gpu?.resize(canvas.width, canvas.height, dpr);
        root.setTransform(dpr, 0, 0, dpr, 0, 0);
        const stack = [], runs = new SnapshotRuns(), texts = [];
        let ctx = root, boxes = [], behind = null;

        // Boxes in a row go to the GPU together. Anything else has to wait for them.
        function flush() {
            if (!boxes.length) return;
            gpu.drawBoxes(new Float32Array(boxes), w, h, dpr);
            blit(ctx, gpuCanvas, dpr);
            boxes = [];
        }
        function backdrop(s, source, mark) {
            const [left, top, width, height] = around(s, 1);
            if (left >= w || top >= h || left + width <= 0 || top + height <= 0) return;
            reduce(missingEffect(s, gpu));
            if (gpu) {
                const crop = crops ? backdropCrop(s, source.width, source.height, dpr) :
                    { x: 0, y: 0, width: source.width, height: source.height };
                gpu.drawBackdrop(s, source, { ...crop, stamp: mark }, w, h, dpr);
                blit(ctx, gpuCanvas, dpr);
            } else blurOnly(ctx, s, source, dpr);
            paintShape(ctx, { ...s, geometry: 0, shadows: [], strokes: s.border ? [s.border] : [],
                fill: s.tint[3] > 0 ? { kind: 1, color: s.tint } : null }, dpr);
        }
        /** A surface that the GPU draws whole, with the light and the shadow around it. */
        function material(s, source) {
            const lens = s.glass && { ...s, ...s.glass, profile: s.material[0], bezel: s.material[1] };
            if (lens) reduce(missingEffect(lens, gpu));
            gpu.drawSurface(s, lens ? source : null, lens && backdropCrop(lens, source.width, source.height, dpr), w, h, dpr);
            blit(ctx, gpuCanvas, dpr);
        }

        const stream = decoder.read(words, pool), able = gpu?.capabilities;
        keepContours(media, stream, id => { if (tiles.delete(id)) gpu?.releaseContour(id); });
        if (able?.contours) for (const s of stream) for (const { id, revision } of contoursOf(s)) {
            const { atlas, revision: known, viewBox } = media.contours.get(id) ?? {};
            if (!atlas || known !== revision || tiles.get(id) === atlas) continue;
            const { rgba, width, height, scale, origin } = atlas;
            gpu.uploadContour(id, revision, rgba, width, height, viewBox, { scale, origin });
            tiles.set(id, atlas);
        }
        // The canvas clips to paths by itself.
        const drawn = s => s.op !== PUSH_CONTOUR_CLIP && able?.surfaces && (able.lightSpill || !s.spills.length) &&
            contoursOf(s).every(({ id }) => tiles.has(id) && tiles.get(id) === media.contours.get(id)?.atlas);
        for (const s of plainMaterials(stream, media, reduce, drawn, true)) {
            const box = gpu && s.op === SHAPE && packBox(s);
            if (box) {
                const [x, y, width, height] = s.rect;
                if (x + width < -1 || y + height < -1 || x > w + 1 || y > h + 1) continue;
                boxes.push(...box);
                if (boxes.length === MAX_BOXES * BOX_FLOATS) flush();
                continue;
            }
            flush();
            switch (s.op) {
            case UPLOAD_QUAD_BATCH:
                if (gpu?.capabilities.quadBatches) gpu.uploadQuadBatch(s.id, s.revision, s.instances, s.count);
                // The instances are a view of the module's memory, which the next call may move.
                else batches.set(s.id, { revision: s.revision, count: s.count, instances: s.instances.slice() });
                break;
            case RELEASE_QUAD_BATCH:
                gpu?.releaseQuadBatch(s.id);
                batches.delete(s.id);
                break;
            case DRAW_QUAD_BATCH: {
                const [x, y, width, height] = s.bounds;
                if (width <= 0 || height <= 0 || x + width <= 0 || y + height <= 0 || x >= w || y >= h) break;
                if (gpu?.capabilities.quadBatches) {
                    gpu.drawQuadBatch(s, w, h, dpr);
                    blit(ctx, gpuCanvas, dpr);
                    break;
                }
                reduce("Without WebGPU or WebGL 2, lit tiles are flat.");
                const batch = batches.get(s.id);
                if (batch?.revision === s.revision) paintQuadBatch(ctx, s, batch.instances, batch.count);
                break;
            }
            case CLEAR:
                ctx.clearRect(0, 0, w, h);
                ctx.fillStyle = css(s.color);
                ctx.fillRect(0, 0, w, h);
                break;
            case FRAGMENT_SHAPE:
                reduce(`Mosaic fragment #${s.fragment.id} (canvas2d) uses its fallback fill. A resident GPU is required.`);
                paintShape(ctx, s, dpr);
                break;
            case SHAPE: paintShape(ctx, s, dpr); break;
            case TEXT:
                drawText(ctx, s, glyphs, dpr, () => surface(dpr));
                texts.push(s.lines.reduce((all, { text, baseline }, i) =>
                    all + (i && baseline !== s.lines[i - 1].baseline ? " " : "") + text, ""));
                break;
            case PUSH_CLIP:
                ctx.save();
                trace(ctx, s);
                if (s.inverted) ctx.rect(0, 0, w, h);
                ctx.clip("evenodd");
                break;
            case POP_CLIP: ctx.restore(); break;
            case PUSH_LAYER:
            case PUSH_FOREGROUND:
            case PUSH_FOREGROUND_SURFACE:
                stack.push({ parent: ctx, layer: s });
                ctx = surface(dpr);
                if (s.bounds) {
                    ctx.beginPath();
                    ctx.rect(...s.bounds);
                    ctx.clip();
                }
                break;
            case POP_LAYER:
            case POP_FOREGROUND: {
                if (!stack.length) throw new RangeError("Unbalanced Mosaic layers");
                const child = ctx, { parent, layer } = stack.pop();
                ctx = parent;
                runs.leave(stack.length);
                if (s.op === POP_FOREGROUND) {
                    if (layer.op === PUSH_FOREGROUND_SURFACE) material(layer, child.canvas);
                    else backdrop(layer, child.canvas, ++stamp);
                    break;
                }
                if (layer.masks.length) {
                    const mask = maskCanvas(layer.masks, dpr);
                    child.setTransform(1, 0, 0, 1, 0, 0);
                    child.globalCompositeOperation = "destination-in";
                    child.drawImage(mask.canvas, mask.left, mask.top);
                }
                ctx.save();
                ctx.globalAlpha = Math.min(1, Math.max(0, layer.opacity));
                blit(ctx, child.canvas, dpr);
                ctx.restore();
                break;
            }
            case BACKDROP:
            case DRAW_SURFACE: {
                const put = s.op === BACKDROP ? backdrop : material, back = s.op === BACKDROP ? s.behind : s.glass?.behind;
                const shared = (s.op === BACKDROP || s.glass) && runs.shares({ behind: back, rect: s.rect }, stack.length);
                if (!back) {
                    put(s, ctx.canvas, ++stamp);
                    break;
                }
                if (!shared) {
                    const copy = newCanvas(canvas.width, canvas.height);
                    copy.getContext("2d").drawImage(ctx.canvas, 0, 0);
                    behind = { copy, mark: ++stamp };
                }
                put(s, behind.copy, behind.mark);
                break;
            }
            case IMAGE: drawImage(ctx, s); break;
            case IMAGE_UPLOAD:
                images.set(s.key, upload(s, pixels));
                masks.clear();
                break;
            case GLYPH_UPLOAD: media.glyphs.set(s.key, upload(s, pixels)); break;
            }
        }
        flush();
        if (stack.length) throw new RangeError("Unbalanced Mosaic layers");
        return texts;
    }
    return {
        draw,
        ready: connect(),
        get kind() { return gpu?.kind ?? "canvas2d"; },
        get capabilities() { return gpu?.capabilities; },
        dispose() {
            disposed = true;
            gpu?.dispose();
        },
    };
}

/** The outline of a contour that is fit in the middle of `rect`, as the path of a shape. */
function contourPath({ contours }, { id, revision }, [, , w, h]) {
    const known = contours.get(id);
    if (known?.revision !== revision || !known.rings) return null;
    const [left, top, width, height] = known.viewBox, fit = Math.min(w / width, h / height);
    const x = left + width / 2, y = top + height / 2;
    return { geometry: 2, join: 0, miter: 4, evenOdd: known.evenOdd,
        contours: known.rings.map(ring => ({ closed: 1, points: ring.map(([px, py]) => [(px - x) * fit, (py - y) * fit]) })) };
}

/** What a surface or a clip to a contour becomes where there is no shader for it: flat shapes and plain glass. */
function plainMaterial(s, media, reduce, paths) {
    const path = s.contour && contourPath(media, s.contour, s.rect), outline = shapeOf(s, path ?? { geometry: s.geometry === 1 ? 1 : 0 });
    if (s.op === PUSH_CONTOUR_CLIP) {
        if (!paths || !path) reduce("Contour clips use bounding boxes on this backend.");
        return [{ ...outline, op: PUSH_CLIP, inverted: s.inverted }];
    }
    const { glass, material: m, shadows, fill, strokes } = s, out = [];
    if ((s.contour && !path) || s.medium || s.spills.length || (m && (!glass || m[0] >= 8 || m[7] || m[10])) ||
        glass?.transmission.slice(0, 3).some(x => x !== 1))
        reduce("Surface lighting, transmission, contours and spill are unavailable on this backend.");
    if (!glass) return [{ ...outline, fill, strokes, shadows }];
    const lens = { ...outline, ...glass, lights: s.lights, op: BACKDROP,
        profile: m[0], bezel: m[1], gloss: m[3], easePx: m[9], tint: [0, 0, 0, 0], border: null };
    const clip = { ...outline, op: PUSH_CLIP, inverted: 0 }, pop = { op: POP_CLIP };
    // The shadow comes after the glass, which must not see it, and only shows around it.
    if (shadows.length) out.push({ ...clip, inverted: 1 }, { ...outline, shadows }, pop);
    // What is between the push and the pop of a foreground is what its glass shows.
    if (s.op === PUSH_FOREGROUND_SURFACE) return [...out, { ...lens, op: PUSH_FOREGROUND,
        tint: fill?.kind === 1 ? fill.color : lens.tint, border: strokes[0] ?? null }];
    if (fill || strokes.length) out.push({ ...outline, fill, strokes });
    return [...(path ? [clip, lens, pop] : [lens]), ...out];
}

/** `records`, with plain ones in place of the surfaces that `able` says no to. `paths` tells that clips can be paths. */
function plainMaterials(records, media, reduce, able, paths = false) {
    if (!records.some(s => isMaterial(s.op) && !able(s))) return records;
    const out = [];
    for (const s of records) {
        if (!isMaterial(s.op) || able(s)) {
            out.push(s);
            continue;
        }
        // What a renderer works out for a shape stays with it, so the shapes stay too.
        const [, , w, h] = s.rect;
        if (s.plain?.w !== w || s.plain.h !== h) s.plain = { w, h, list: plainMaterial(s, media, reduce, paths) };
        out.push(...s.plain.list);
    }
    return out;
}
