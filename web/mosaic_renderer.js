// Draws decoded frames on a 2D canvas, with a GPU for the glass and lit quads where the browser has one. Paths
// are built with the rotation of their shape, but filled without it: paints stay where they are
// when a shape turns.
import {
    UPLOAD_QUAD_BATCH, DRAW_QUAD_BATCH, RELEASE_QUAD_BATCH,
    BACKDROP, CLEAR, GLYPH_UPLOAD, IMAGE, IMAGE_UPLOAD, POP_CLIP, POP_FOREGROUND, POP_LAYER,
    PUSH_CLIP, PUSH_FOREGROUND, PUSH_LAYER, SHAPE, TEXT, decodeCommands,
} from "./mosaic_stream.js";
import { css, encode, maskAlpha, paintWith } from "./mosaic_paint.js";
import { drawText } from "./mosaic_text.js";
import { BOX_FLOATS, MAX_BOXES, checkBackend } from "./mosaic_gpu_contract.js";
import { alignCrop, blurLevel, initWebGpu } from "./mosaic_web.js";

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
 */
export function backdropCrop(s, width, height, dpr) {
    const [x, y, w, h] = s.rect, scale = Math.max(s.scale, 0.05), { amplitude, kind } = s.displacement;
    // Snell bends by up to this much where the surface stands upright. Blue bends the most.
    const index = Math.max(s.index, 1.0001), blue = index + (index - 1) * Math.min(1, Math.max(0, s.dispersion)) * 0.25;
    const bend = s.bezel > 0 && s.thickness > 0 ? s.thickness * Math.sqrt(blue * blue - 1) : 0;
    // These profiles only bend toward the middle, so what they show lies within the lens or across it.
    const inward = [0, 1, 2, 4, 7].includes(s.profile) || s.profile > 7;
    const half = v => inward ? Math.max(v / 2 / scale, bend) : v / 2 / scale + bend;
    const reduction = blurLevel(s.sigma * dpr).reduction;
    const pad = (kind ? Math.max(0, amplitude) : 0) + (s.kernel.kind === 1 ? Math.abs(s.kernel.strength) : 0) +
        3 * Math.max(0, s.sigma) + (2 * reduction + 1 / scale + 1) / dpr;
    const c = Math.abs(Math.cos(s.rotation)), sn = Math.abs(Math.sin(s.rotation)), hx = half(w), hy = half(h);
    const ex = c * hx + sn * hy + pad, ey = sn * hx + c * hy + pad;
    const cx = x + w / 2 - s.translate[0] / scale, cy = y + h / 2 - s.translate[1] / scale;
    const crop = { x: (cx - ex) * dpr, y: (cy - ey) * dpr, width: 2 * ex * dpr, height: 2 * ey * dpr };
    if (!Object.values(crop).every(Number.isFinite)) return { x: 0, y: 0, width, height };
    return alignCrop(crop, width, height);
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

/** Box around a turned shape, with `pad` more on every side. */
function around({ rect: [x, y, w, h], rotation, contours }, pad) {
    let hx = w / 2, hy = h / 2;
    for (const [px, py] of (contours ?? []).flatMap(c => c.points)) {
        hx = Math.max(hx, Math.abs(px));
        hy = Math.max(hy, Math.abs(py));
    }
    const c = Math.abs(Math.cos(rotation)), s = Math.abs(Math.sin(rotation));
    const ex = c * hx + s * hy + pad, ey = s * hx + c * hy + pad;
    return [x + w / 2 - ex, y + h / 2 - ey, 2 * ex, 2 * ey];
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
    ctx.lineJoin = s.join ? "miter" : "round";
    ctx.lineCap = ["butt", "round", "square"][s.cap] ?? "butt";
    ctx.miterLimit = s.miter || 4;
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
    if (s.fill) paintWith(ctx, s.fill, s.rect, around(s, 1), dpr, () => {
        trace(ctx, s);
        ctx.fill(rule);
    });
    for (const stroke of s.strokes) {
        if (!stroke.edges || stroke.width <= 0) continue;
        ctx.save();
        if (stroke.edges !== 15 && !s.geometry) clipToEdges(ctx, s, stroke);
        ctx.lineWidth = stroke.width;
        // A miter can reach past the outline by its limit.
        const reach = (s.join ? ctx.miterLimit : 1) * stroke.width + Math.max(0, stroke.offset) + 1;
        paintWith(ctx, stroke.paint, s.rect, around(s, reach), dpr, () => {
            trace(ctx, s, stroke.offset);
            ctx.stroke();
        });
        ctx.restore();
    }
    ctx.restore();
}

/** Floats of `s` for the GPU box pass, or null if only the canvas can draw it. */
export function packBox(s) {
    const stroke = s.strokes[0];
    if (s.geometry === 2 || s.rotation || s.fill?.kind !== 1 || s.shadows.length || s.strokes.length > 1 ||
        s.radii.some(r => r !== s.radii[0]) || s.exps.some(n => n !== s.exps[0] || n < 2) ||
        (s.geometry === 1 && s.sweep < 2 * Math.PI)) return null;
    if (stroke && (stroke.edges !== 15 || stroke.paint?.kind !== 1 || stroke.offset !== -stroke.width / 2)) return null;
    const encoded = ([r, g, b, a]) => [encode(r), encode(g), encode(b), a];
    return [...s.rect, ...encoded(s.fill.color), ...encoded(stroke?.paint.color ?? [0, 0, 0, 0]),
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

/** Pixels of an upload, with a canvas that shows them. Glyphs are white with their coverage. */
function upload({ op, width, height, offset, length }, pixels) {
    const glyph = op === GLYPH_UPLOAD;
    if (!width || !height || offset + length > pixels.length || length !== width * height * (glyph ? 1 : 4))
        throw new RangeError("Invalid Mosaic texture extent");
    const image = new ImageData(width, height), bytes = pixels.subarray(offset, offset + length);
    if (glyph) {
        image.data.fill(255);
        bytes.forEach((v, i) => { image.data[4 * i + 3] = v; });
    } else image.data.set(bytes);
    const canvas = newCanvas(width, height);
    canvas.getContext("2d").putImageData(image, 0, 0);
    return { canvas, image };
}

const MAX_CACHED_MASKS = 16;

/** The GPU drivers by name, in the order that "auto" tries them. A page may be served without WebGL. */
const drivers = {
    webgpu: initWebGpu,
    async webgl2(target, onLost) {
        let driver;
        try { driver = await import("./mosaic_webgl.js"); } catch { return null; }
        return driver.initWebGl(target, onLost);
    },
};

/**
 * `forceBackend` is "auto", "webgpu", "webgl2" or "canvas". Whatever is not there leaves the
 * canvas to draw alone. `initGpu` replaces the drivers of this package. `onReduced` gets a sentence
 * for every effect that this browser has to leave out, once each. `onRestore` is called when a lost
 * GPU was replaced, by the canvas if need be, and the batches have to be uploaded again.
 */
export async function createRenderer(canvas, {
    onReduced = () => {}, initGpu, forceBackend = "auto", onRestore = () => {},
} = {}) {
    if (!["auto", "canvas", ...Object.keys(drivers)].includes(forceBackend))
        throw new TypeError(`Unknown Mosaic backend ${forceBackend}`);
    const root = canvas.getContext("2d"), reduced = new Set();
    function reduce(message) {
        if (!message || reduced.has(message)) return;
        reduced.add(message);
        onReduced(message);
    }
    const factories = forceBackend === "canvas" ? [] : initGpu ? [initGpu] :
        forceBackend === "auto" ? Object.values(drivers) : [drivers[forceBackend]];
    let gpuCanvas, gpu, crops = false, disposed = false;
    /** Batches for the canvas to draw. A GPU that draws them keeps its own. */
    const batches = new Map();
    async function connect() {
        for (const factory of factories) {
            // A canvas only ever has one kind of context, even if setting it up failed.
            const target = newCanvas(1, 1);
            let backend = null;
            try { backend = await factory(target, recover); }
            catch (error) { console.warn(`A Mosaic GPU driver failed: ${error?.message ?? error}`); }
            if (disposed) { backend?.dispose(); return; }
            if (!backend) continue;
            gpu = checkBackend(backend);
            gpuCanvas = target;
            // Drivers from elsewhere may tell pictures apart by their stamp alone.
            crops = !initGpu || Boolean(gpu.capabilities.croppedBackdrops);
            return;
        }
        if (forceBackend !== "auto" && forceBackend !== "canvas") reduce(`The ${forceBackend} renderer is not available here.`);
    }
    async function recover() {
        if (!gpu || disposed) return;
        const previous = gpu;
        gpu = null;
        previous.dispose();
        await connect();
        batches.clear();
        if (!disposed) onRestore();
    }
    await connect();
    const images = new Map(), glyphs = new Map(), masks = new Map();
    let stamp = 0;

    function surface(dpr) {
        const ctx = newCanvas(canvas.width, canvas.height).getContext("2d");
        ctx.scale(dpr, dpr);
        return ctx;
    }
    const blit = (ctx, source, dpr) => ctx.drawImage(source, 0, 0, source.width / dpr, source.height / dpr);

    /** Canvas with the alpha that `list` leaves, and its place in device pixels. */
    function maskCanvas(list, dpr) {
        const key = JSON.stringify([list, canvas.width, canvas.height, dpr], (_, v) => typeof v === "bigint" ? `${v}` : v);
        let made = masks.get(key);
        if (!made) {
            const edge = (at, limit) => Math.min(limit, Math.max(0, at));
            const left = edge(Math.floor(Math.min(...list.map(m => m.rect[0])) * dpr), canvas.width);
            const top = edge(Math.floor(Math.min(...list.map(m => m.rect[1])) * dpr), canvas.height);
            const right = edge(Math.ceil(Math.max(...list.map(m => m.rect[0] + m.rect[2])) * dpr), canvas.width);
            const bottom = edge(Math.ceil(Math.max(...list.map(m => m.rect[1] + m.rect[3])) * dpr), canvas.height);
            const width = Math.max(1, right - left), height = Math.max(1, bottom - top);
            const alpha = maskAlpha(list, k => images.get(k)?.image, left / dpr, top / dpr, width, height, dpr);
            const image = new ImageData(width, height);
            for (let i = 0; i < alpha.length; i++) image.data[4 * i + 3] = alpha[i];
            made = { canvas: newCanvas(width, height), left, top };
            made.canvas.getContext("2d").putImageData(image, 0, 0);
        }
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

    /** Draws a frame, and returns its texts in the order that they were painted. */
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

        for (const s of decodeCommands(words, pool)) {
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
                    backdrop(layer, child.canvas, ++stamp);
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
            case BACKDROP: {
                const shared = runs.shares(s, stack.length);
                if (!s.behind) {
                    backdrop(s, ctx.canvas, ++stamp);
                    break;
                }
                if (!shared) {
                    const copy = newCanvas(canvas.width, canvas.height);
                    copy.getContext("2d").drawImage(ctx.canvas, 0, 0);
                    behind = { copy, mark: ++stamp };
                }
                backdrop(s, behind.copy, behind.mark);
                break;
            }
            case IMAGE: drawImage(ctx, s); break;
            case IMAGE_UPLOAD:
                images.set(s.key, upload(s, pixels));
                masks.clear();
                break;
            case GLYPH_UPLOAD: glyphs.set(s.key, upload(s, pixels).canvas); break;
            }
        }
        flush();
        if (stack.length) throw new RangeError("Unbalanced Mosaic layers");
        return texts;
    }
    return {
        draw,
        get kind() { return gpu?.kind ?? "canvas2d"; },
        destroy() { disposed = true; gpu?.dispose(); },
    };
}
