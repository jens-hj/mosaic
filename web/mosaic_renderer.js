// Draws decoded frames on a 2D canvas, with WebGPU for the glass where the browser has it. Paths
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
import { initWebGpu } from "./mosaic_web.js";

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
    return bends && !gpu ? "Without WebGPU, glass only blurs and tints." : "";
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
        ctx.save();
        ctx.translate(dx, dy);
        ctx.filter = `blur(${Math.max(0, blur * dpr / 2)}px)`;
        trace(ctx, s, spread);
        ctx.fillStyle = css(color);
        ctx.fill(rule);
        ctx.restore();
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

/** Floats of `s` for the WebGPU box pass, or null if only the canvas can draw it. */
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

/** `onReduced` gets a sentence for every effect that this browser has to leave out, once each. */
export async function createRenderer(canvas, {
    onReduced = () => {}, initGpu = initWebGpu, onRestore = () => {},
} = {}) {
    const root = canvas.getContext("2d");
    let gpuCanvas, gpu, disposed = false;
    async function connect() {
        const target = newCanvas(1, 1);
        let backend;
        try { backend = await initGpu(target, recover); }
        catch { backend = null; }
        if (disposed) { backend?.dispose(); return; }
        gpuCanvas = target;
        gpu = backend && checkBackend(backend);
    }
    async function recover() {
        if (!gpu || disposed) return;
        const previous = gpu;
        gpu = null;
        previous.dispose();
        await connect();
        if (!disposed) onRestore();
    }
    await connect();
    const images = new Map(), glyphs = new Map(), masks = new Map(), reduced = new Set();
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

    function draw(words, pool, pixels, dpr) {
        const w = canvas.width / dpr, h = canvas.height / dpr;
        if (gpu?.isLost()) void recover();
        gpu?.resize(canvas.width, canvas.height, dpr);
        root.setTransform(dpr, 0, 0, dpr, 0, 0);
        const stack = [], runs = new SnapshotRuns();
        let ctx = root, boxes = [], behind = null;

        // Boxes in a row go to the GPU together. Anything else has to wait for them.
        function flush() {
            if (!boxes.length) return;
            gpu.drawBoxes(new Float32Array(boxes), w, h, dpr);
            blit(ctx, gpuCanvas, dpr);
            boxes = [];
        }
        function backdrop(s, source, mark) {
            const missing = missingEffect(s, gpu);
            if (missing && !reduced.has(missing)) {
                reduced.add(missing);
                onReduced(missing);
            }
            if (gpu) {
                gpu.drawBackdrop(s, source, { x: 0, y: 0, width: source.width, height: source.height, stamp: mark }, w, h, dpr);
                blit(ctx, gpuCanvas, dpr);
            } else blurOnly(ctx, s, source, dpr);
            paintShape(ctx, { ...s, geometry: 0, shadows: [], strokes: s.border ? [s.border] : [],
                fill: s.tint[3] > 0 ? { kind: 1, color: s.tint } : null }, dpr);
        }

        for (const s of decodeCommands(words, pool)) {
            const box = gpu && s.op === SHAPE && packBox(s);
            if (box) {
                boxes.push(...box);
                if (boxes.length === MAX_BOXES * BOX_FLOATS) flush();
                continue;
            }
            flush();
            switch (s.op) {
            case UPLOAD_QUAD_BATCH:
                gpu?.uploadQuadBatch(s.id, s.revision, s.instances, s.count);
                break;
            case RELEASE_QUAD_BATCH:
                gpu?.releaseQuadBatch(s.id);
                break;
            case DRAW_QUAD_BATCH: {
                const [x, y, width, height] = s.bounds;
                if (x + width <= 0 || y + height <= 0 || x >= w || y >= h) break;
                if (gpu?.capabilities.quadBatches) {
                    gpu.drawQuadBatch(s, w, h, dpr);
                    blit(ctx, gpuCanvas, dpr);
                } else if (!reduced.has("quads")) {
                    reduced.add("quads");
                    onReduced("Lit quad batches are unavailable on this renderer.");
                }
                break;
            }
            case CLEAR:
                ctx.clearRect(0, 0, w, h);
                ctx.fillStyle = css(s.color);
                ctx.fillRect(0, 0, w, h);
                break;
            case SHAPE: paintShape(ctx, s, dpr); break;
            case TEXT: drawText(ctx, s, glyphs, dpr, () => surface(dpr)); break;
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
    }
    return {
        draw,
        get kind() { return gpu?.kind ?? "canvas2d"; },
        destroy() { disposed = true; gpu?.dispose(); },
    };
}
