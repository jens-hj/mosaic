// The retained host uses a length-prefixed stream. Legacy v3 clients continue
// to import mountMosaicWeb from mosaic_web.js.
import { initWebGpu, mountMosaicWeb } from "./mosaic_web.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
const CLEAR = 1, SHAPE = 2, TEXT = 3, PUSH_CLIP = 4, POP_CLIP = 5,
    PUSH_LAYER = 6, POP_LAYER = 7, BACKDROP = 8, IMAGE = 9,
    PUSH_FOREGROUND = 10, POP_FOREGROUND = 11, IMAGE_UPLOAD = 12, GLYPH_UPLOAD = 13;

class Reader {
    constructor(words, pool, start, end) {
        this.words = words;
        this.pool = pool;
        this.i = start;
        this.end = end;
    }
    word() {
        if (this.i >= this.end) throw new RangeError("Truncated Mosaic record");
        return this.words[this.i++];
    }
    many(n, read) {
        if (!Number.isSafeInteger(n) || n < 0 || n > this.end - this.i)
            throw new RangeError("Invalid Mosaic item count");
        return Array.from({ length: n }, () => read());
    }
    quad() { return [this.word(), this.word(), this.word(), this.word()]; }
    key() {
        const [a, b, c, d] = this.quad().map(BigInt);
        return a | b << 16n | c << 32n | d << 48n;
    }
    string() {
        const start = this.word(), length = this.word();
        if (start < 0 || length < 0 || start + length > this.pool.length)
            throw new RangeError("Invalid Mosaic UTF-8 span");
        return decoder.decode(this.pool.subarray(start, start + length));
    }
    outline() {
        return { rect: this.quad(), radii: this.quad(), exps: this.quad(), rotation: this.word() };
    }
    paint() {
        const kind = this.word();
        if (!kind) return null;
        if (kind === 1) return { kind, color: this.quad() };
        if (kind === 8) return { kind, layers: this.many(this.word(), () =>
            ({ blend: this.word(), paint: this.paint() })) };
        const coords = this.quad();
        if (kind === 7) return { kind, coords, cols: this.word(), rows: this.word(), space: this.word(),
            colors: this.many(this.word(), () => this.quad()) };
        if (kind < 2 || kind > 6) throw new RangeError("Unknown paint kind");
        return { kind, coords, space: this.word(), extend: this.word(),
            stops: this.many(this.word(), () => ({ at: this.word(), color: this.quad() })) };
    }
    stroke() {
        return { width: this.word(), offset: this.word(), edges: this.word(), paint: this.paint() };
    }
    backdrop() {
        return { ...this.outline(), sigma: this.word(), bezel: this.word(), thickness: this.word(),
            index: this.word(), dispersion: this.word(), profile: this.word(), gloss: this.word(),
            tint: this.quad(), transform: this.quad(), border: this.i < this.end ? this.stroke() : null };
    }
    record(op) {
        switch (op) {
        case CLEAR: return { color: this.quad() };
        case SHAPE: {
            const shape = { ...this.outline(), geometry: this.word() };
            if (shape.geometry === 1) Object.assign(shape, {
                start: this.word(), sweep: this.word(), cap: this.word(),
            });
            if (shape.geometry === 2) Object.assign(shape, {
                closed: this.word(), cap: this.word(), join: this.word(), miter: this.word(),
                points: this.many(this.word(), () => [this.word(), this.word()]),
            });
            shape.fill = this.paint();
            shape.strokes = this.many(this.word(), () => this.stroke());
            shape.shadows = this.many(this.word(), () => ({ props: this.quad(), color: this.quad() }));
            return shape;
        }
        case TEXT: {
            const text = { x: this.word(), y: this.word(), size: this.word(), weight: this.word(),
                color: this.quad(), value: this.string(), rotation: this.word(), family: this.string(),
                italic: this.word(), spacing: this.word(), width: this.word(), align: this.word(),
                maxLines: this.word(), ellipsis: this.word(), decoration: this.word(), paint: this.paint() };
            text.glyphs = this.many((this.end - this.i) / 8, () => ({ key: this.key(), rect: this.quad() }));
            return text;
        }
        case PUSH_CLIP: return { ...this.outline(), inverted: this.word() };
        case PUSH_LAYER: {
            const opacity = this.word(), bounded = this.word(), bounds = this.quad(), masks = [];
            while (this.i < this.end) masks.push({ rect: this.quad(), key: this.key(), uv: this.quad(),
                opacity: this.word(), inverted: this.word(), luminance: this.word(),
                composite: this.word(), paint: this.paint() });
            return { opacity, bounds: bounded ? bounds : null, masks };
        }
        case PUSH_FOREGROUND:
        case BACKDROP: return this.backdrop();
        case IMAGE: return { key: this.key(), rect: this.quad(), uv: this.quad(), rotation: this.word() };
        case GLYPH_UPLOAD:
        case IMAGE_UPLOAD: return { key: this.key(), width: this.word(), height: this.word(),
            offset: Number(this.key()), length: Number(this.key()) };
        default: return {};
        }
    }
}

export function* decodeCommands(words, pool) {
    for (let i = 0; i < words.length;) {
        const op = words[i], size = words[i + 1];
        if (!Number.isSafeInteger(size) || size < 2 || i + size > words.length)
            throw new RangeError("Invalid Mosaic record size");
        const reader = new Reader(words, pool, i + 2, i + size);
        yield { op, ...reader.record(op) };
        i += size;
    }
}

const srgb = x => x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
const rgba = ([r, g, b, a]) => [srgb(r), srgb(g), srgb(b), a];
function css(color) {
    const [r, g, b, a] = rgba(color);
    return `rgba(${r * 255},${g * 255},${b * 255},${a})`;
}

function brush(ctx, paint, rect) {
    if (!paint) return "transparent";
    if (paint.kind === 1) return css(paint.color);
    if (paint.kind === 8) return brush(ctx, paint.layers.at(-1)?.paint, rect);
    const [x, y, w, h] = rect;
    const [a, b, c, d] = paint.coords;
    if (paint.kind === 7) {
        const mesh = document.createElement("canvas");
        mesh.width = paint.cols; mesh.height = paint.rows;
        const m = mesh.getContext("2d");
        paint.colors.forEach((v, i) => {
            m.fillStyle = css(v);
            m.fillRect(i % paint.cols, Math.floor(i / paint.cols), 1, 1);
        });
        const pattern = ctx.createPattern(mesh, "no-repeat");
        pattern?.setTransform(new DOMMatrix().translate(a, b).scale(c / mesh.width, d / mesh.height));
        return pattern || "transparent";
    }
    let grad;
    if (paint.kind === 2) grad = ctx.createLinearGradient(a, b, c, d);
    else if (paint.kind === 3) {
        const dx = Math.cos(a * Math.PI / 180), dy = Math.sin(a * Math.PI / 180);
        const len = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
        const cx = x + w / 2, cy = y + h / 2;
        grad = ctx.createLinearGradient(cx - dx * len, cy - dy * len, cx + dx * len, cy + dy * len);
    } else if (paint.kind === 5 && ctx.createConicGradient) grad = ctx.createConicGradient(c, a, b);
    else grad = ctx.createRadialGradient(a, b, 0, a, b, Math.max(Math.abs(c), Math.abs(d), 0.001));
    for (const stop of paint.stops) grad.addColorStop(Math.min(1, Math.max(0, stop.at)), css(stop.color));
    return grad;
}

function rotate(ctx, { rect: [x, y, w, h], rotation }) {
    if (!rotation) return;
    ctx.translate(x + w / 2, y + h / 2);
    ctx.rotate(rotation);
    ctx.translate(-x - w / 2, -y - h / 2);
}

function outline(ctx, shape, offset = 0) {
    const [x, y, w, h] = shape.rect;
    const cx = x + w / 2, cy = y + h / 2;
    if (shape.geometry === 1) {
        ctx.ellipse(cx, cy, Math.max(0, w / 2 + offset), Math.max(0, h / 2 + offset),
            0, shape.start, shape.start + shape.sweep, shape.sweep < 0);
    } else if (shape.geometry === 2) {
        shape.points.forEach(([px, py], i) => i ? ctx.lineTo(cx + px, cy + py) : ctx.moveTo(cx + px, cy + py));
        if (shape.closed) ctx.closePath();
    } else {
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
}

function paintPath(ctx, shape, paint, stroke) {
    if (!paint) return;
    if (paint.kind === 8) {
        for (const layer of paint.layers) {
            ctx.save();
            ctx.globalCompositeOperation = layer.blend === 256 ? "lighter" : layer.blend === 512 ? "multiply" : "source-over";
            paintPath(ctx, shape, layer.paint, stroke);
            ctx.restore();
        }
    } else if (stroke) {
        ctx.lineWidth = stroke.width;
        ctx.strokeStyle = brush(ctx, paint, shape.rect);
        ctx.stroke();
    } else {
        ctx.fillStyle = brush(ctx, paint, shape.rect);
        ctx.fill();
    }
}

function paintShape(ctx, s, dpr) {
    ctx.save();
    rotate(ctx, s);
    ctx.lineJoin = s.join ? "miter" : "round";
    ctx.lineCap = ["butt", "round", "square"][s.cap] || "butt";
    ctx.miterLimit = s.miter || 4;
    for (const { props: [dx, dy, blur, spread], color } of s.shadows) {
        ctx.save();
        ctx.translate(dx, dy);
        ctx.filter = `blur(${Math.max(0, blur * dpr / 2)}px)`;
        ctx.beginPath(); outline(ctx, s, spread);
        ctx.fillStyle = css(color); ctx.fill();
        ctx.restore();
    }
    ctx.beginPath(); outline(ctx, s);
    paintPath(ctx, s, s.fill);
    for (const st of s.strokes) {
        if (!st.edges || st.width <= 0) continue;
        ctx.save();
        if (st.edges !== 15 && !s.geometry) {
            const [x, y, w, h] = s.rect, pad = st.width + Math.abs(st.offset);
            ctx.beginPath();
            if (st.edges & 1) ctx.rect(x - pad, y - pad, 2 * pad, h + 2 * pad);
            if (st.edges & 2) ctx.rect(x + w - pad, y - pad, 2 * pad, h + 2 * pad);
            if (st.edges & 4) ctx.rect(x - pad, y - pad, w + 2 * pad, 2 * pad);
            if (st.edges & 8) ctx.rect(x - pad, y + h - pad, w + 2 * pad, 2 * pad);
            ctx.clip();
        }
        ctx.beginPath(); outline(ctx, s, st.offset);
        paintPath(ctx, s, st.paint, st);
        ctx.restore();
    }
    ctx.restore();
}

function surface(parent, dpr) {
    const canvas = document.createElement("canvas");
    canvas.width = parent.width;
    canvas.height = parent.height;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    return ctx;
}

function blit(ctx, source, dpr) {
    ctx.drawImage(source, 0, 0, source.width / dpr, source.height / dpr);
}

function drawImage(ctx, img, shape) {
    if (!img) return;
    const [u, v, w, h] = shape.uv;
    ctx.save();
    rotate(ctx, shape);
    ctx.drawImage(img, u * img.width, v * img.height, w * img.width, h * img.height, ...shape.rect);
    ctx.restore();
}

function upload(record, pixels) {
    const { width, height, offset, length, op } = record;
    const glyph = op === GLYPH_UPLOAD;
    if (!width || !height || offset + length > pixels.length || length !== width * height * (glyph ? 1 : 4))
        throw new RangeError("Invalid Mosaic texture extent");
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d"), image = ctx.createImageData(width, height);
    if (glyph) {
        image.data.fill(255);
        for (let i = 0; i < length; i++) image.data[4 * i + 3] = pixels[offset + i];
    } else image.data.set(pixels.subarray(offset, offset + length));
    ctx.putImageData(image, 0, 0);
    return canvas;
}

function drawText(ctx, t, glyphs) {
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.rotate(t.rotation);
    ctx.font = `${t.italic ? "italic " : ""}${t.weight} ${t.size}px ${t.family || "sans-serif"}`;
    ctx.letterSpacing = `${t.spacing}px`;
    ctx.fillStyle = css(t.color);
    const step = Math.max(1, t.size * 0.6 + t.spacing);
    const limit = t.width > 0 ? Math.max(1, Math.floor(t.width / step)) : Infinity;
    const lines = [];
    for (const paragraph of t.value.split("\n")) {
        const chars = Array.from(paragraph);
        if (t.ellipsis && chars.length > limit) lines.push(chars.slice(0, limit - 1).join("") + "…");
        else if (!chars.length) lines.push("");
        else for (let i = 0; i < chars.length; i += limit) lines.push(chars.slice(i, i + limit).join(""));
    }
    const height = t.size * 1.3;
    for (let i = 0; i < Math.min(lines.length, t.maxLines || Infinity); i++) {
        const line = lines[i], m = ctx.measureText(line), width = m.width;
        const x = t.width && t.align ? (t.width - width) / (t.align === 1 ? 2 : 1) : 0;
        // Center the font's ascent and descent in the line, like the native text engine.
        const y = i * height + (height + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2;
        ctx.fillText(line, x, y);
        if (t.decoration & 1) ctx.fillRect(x, y + t.size * 0.12, width, 1);
        if (t.decoration & 2) ctx.fillRect(x, y - t.size * 0.3, width, 1);
    }
    for (const g of t.glyphs) {
        const mask = glyphs.get(g.key);
        if (!mask) continue;
        const ink = surface(mask, 1);
        ink.drawImage(mask, 0, 0);
        ink.globalCompositeOperation = "source-in";
        ink.fillStyle = brush(ctx, t.paint, g.rect);
        ink.fillRect(0, 0, mask.width, mask.height);
        ctx.drawImage(ink.canvas, ...g.rect);
    }
    ctx.restore();
}

function applyMasks(ctx, masks, images, dpr) {
    if (!masks.length) return;
    const combined = surface(ctx.canvas, dpr);
    for (const m of masks) {
        const mask = surface(ctx.canvas, dpr);
        mask.globalAlpha = m.opacity;
        if (m.key) drawImage(mask, images.get(m.key), m);
        else {
            mask.fillStyle = brush(mask, m.paint, m.rect);
            mask.fillRect(...m.rect);
        }
        if (m.luminance || m.inverted) {
            const img = mask.getImageData(0, 0, mask.canvas.width, mask.canvas.height);
            const p = img.data;
            for (let i = 0; i < p.length; i += 4) {
                if (m.luminance) p[i + 3] *= (0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2]) / 255;
                if (m.inverted) p[i + 3] = 255 - p[i + 3];
            }
            mask.putImageData(img, 0, 0);
        }
        combined.globalCompositeOperation = m === masks[0] ? "source-over" :
            ["source-over", "destination-out", "destination-in", "xor"][m.composite];
        blit(combined, mask.canvas, dpr);
    }
    ctx.globalCompositeOperation = "destination-in";
    blit(ctx, combined.canvas, dpr);
}

// Batch compatible SDF draws on a transparent GPU surface. Flush before text,
// clips or complex paints to keep the exact order of the retained scene.
function gpuShape(s) {
    if (s.geometry === 2 || s.rotation || s.fill?.kind !== 1 || s.shadows.length ||
        s.strokes.length > 1 || s.radii.some(r => r !== s.radii[0]) ||
        s.exps.some(n => n !== s.exps[0] || n < 2) ||
        (s.geometry === 1 && s.sweep < 2 * Math.PI)) return null;
    const st = s.strokes[0];
    if (st && (st.edges !== 15 || st.paint.kind !== 1 || st.offset !== -st.width / 2)) return null;
    return [...s.rect, ...rgba(s.fill.color), ...rgba(st?.paint.color ?? [0, 0, 0, 0]),
        s.radii[0], s.exps[0], s.geometry, 0, 0, 0, 0, 1, 0, st?.width ?? 0, 0, 0];
}

async function createRenderer(canvas) {
    const root = canvas.getContext("2d");
    const gpuCanvas = document.createElement("canvas");
    const gpu = await initWebGpu(gpuCanvas).catch(() => null);
    const images = new Map(), glyphs = new Map();
    function draw(words, pool, pixels, dpr) {
        const w = canvas.width / dpr, h = canvas.height / dpr;
        if (gpu && (gpuCanvas.width !== canvas.width || gpuCanvas.height !== canvas.height)) {
            gpuCanvas.width = canvas.width; gpuCanvas.height = canvas.height;
        }
        root.setTransform(dpr, 0, 0, dpr, 0, 0);
        let ctx = root;
        const stack = [], batch = [];
        function flush(source = null) {
            if (!batch.length) return;
            gpu.render(new Float32Array(batch), batch.length / 24, w, h, dpr, false, { source });
            blit(ctx, gpuCanvas, dpr);
            batch.length = 0;
        }
        function backdrop(s, source) {
            if (gpu && !s.rotation && s.radii.every(r => r === s.radii[0]) && s.exps.every(n => n === s.exps[0])) {
                batch.push(...s.rect, ...rgba(s.tint), 0, 0, 0, 0, s.radii[0], s.exps[0], 0, s.gloss,
                    s.sigma, s.bezel, s.thickness, s.index, s.dispersion, 0, 0, 1);
                flush(source);
            } else {
                ctx.save();
                const transform = ctx.getTransform();
                rotate(ctx, s); ctx.beginPath(); outline(ctx, s); ctx.clip();
                ctx.setTransform(transform);
                ctx.filter = `blur(${s.sigma * dpr}px)`;
                blit(ctx, source, dpr);
                ctx.filter = "none";
                ctx.fillStyle = css(s.tint); ctx.fillRect(0, 0, w, h);
                ctx.restore();
            }
            if (s.border) paintShape(ctx, { ...s, shadows: [], strokes: [s.border] }, dpr);
        }
        for (const s of decodeCommands(words, pool)) {
            const packed = gpu && s.op === SHAPE && gpuShape(s);
            if (packed) {
                batch.push(...packed);
                if (batch.length === 512 * 24) flush();
                continue;
            }
            flush();
            switch (s.op) {
            case CLEAR:
                ctx.clearRect(0, 0, w, h);
                ctx.fillStyle = css(s.color); ctx.fillRect(0, 0, w, h);
                break;
            case SHAPE: paintShape(ctx, s, dpr); break;
            case TEXT: drawText(ctx, s, glyphs); break;
            case PUSH_CLIP: {
                ctx.save();
                const transform = ctx.getTransform();
                ctx.beginPath();
                if (s.inverted) ctx.rect(0, 0, w, h);
                rotate(ctx, s); outline(ctx, s);
                ctx.clip("evenodd"); ctx.setTransform(transform);
                break;
            }
            case POP_CLIP: ctx.restore(); break;
            case PUSH_LAYER:
            case PUSH_FOREGROUND:
                stack.push({ parent: ctx, layer: s });
                ctx = surface(canvas, dpr);
                if (s.bounds) { ctx.beginPath(); ctx.rect(...s.bounds); ctx.clip(); }
                break;
            case POP_LAYER:
            case POP_FOREGROUND: {
                const child = ctx;
                const { parent, layer } = stack.pop();
                ctx = parent;
                if (s.op === POP_FOREGROUND) backdrop(layer, child.canvas);
                else {
                    applyMasks(child, layer.masks, images, dpr);
                    ctx.save(); ctx.globalAlpha *= layer.opacity; blit(ctx, child.canvas, dpr); ctx.restore();
                }
                break;
            }
            case BACKDROP: backdrop(s, ctx.canvas); break;
            case IMAGE: drawImage(ctx, images.get(s.key), s); break;
            case IMAGE_UPLOAD: images.set(s.key, upload(s, pixels)); break;
            case GLYPH_UPLOAD: glyphs.set(s.key, upload(s, pixels)); break;
            }
        }
        flush();
        if (stack.length) throw new RangeError("Unbalanced Mosaic layers");
    }
    return { draw, kind: gpu ? "webgpu" : "canvas2d", destroy: () => gpu?.destroy() };
}

const keys = new Map(Object.entries({
    Tab: 9, Enter: 13, Backspace: 8, Delete: 127, Escape: 27, ArrowLeft: 1073741904,
    ArrowRight: 1073741903, ArrowUp: 1073741906, ArrowDown: 1073741905,
    Home: 1073741898, End: 1073741901, PageUp: 1073741899, PageDown: 1073741902,
}));
const keycode = event => keys.get(event.key) ?? (event.key.length === 1 ? event.key.toLowerCase().codePointAt(0) : 0);

export async function mountMosaicHost(canvas, wasmUrl = "../build/mosaic_web.wasm") {
    const response = await fetch(wasmUrl);
    if (!response.ok) throw new Error(`Mosaic WASM request failed (${response.status})`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    const e = instance.exports;
    if (!e.mosaic_web_create && e.mosaic_web_render_demo) {
        console.warn("Mosaic found a legacy module. Rebuild mosaic_web.wasm to enable interactive views.");
        return mountMosaicWeb(canvas, wasmUrl, instance);
    }
    e.__wasm_call_ctors?.();
    const renderer = await createRenderer(canvas);
    const handle = e.mosaic_web_create(canvas.clientWidth, canvas.clientHeight);
    const buffers = new Map();
    function reserve(name, size) {
        const old = buffers.get(name);
        if (old && old.size >= size) return old.ptr;
        const capacity = Math.max(64, size, (old?.size ?? 0) * 2);
        const ptr = e.blood_alloc(capacity, 16) >>> 0;
        if (!ptr) throw new Error("Mosaic WASM allocation failed");
        if (old) e.blood_free(old.ptr, old.size);
        buffers.set(name, { ptr, size: capacity });
        return ptr;
    }
    function send(fn, value) {
        const bytes = encoder.encode(value);
        const ptr = reserve("input", bytes.length);
        new Uint8Array(e.memory.buffer, ptr, bytes.length).set(bytes);
        return fn(handle, ptr, bytes.length);
    }

    const controller = new AbortController();
    const on = (target, type, fn, options) => target.addEventListener(type, fn, { ...options, signal: controller.signal });
    const theme = matchMedia("(prefers-color-scheme: dark)");
    const ime = document.createElement("textarea");
    ime.setAttribute("aria-label", "Mosaic text input");
    ime.autocomplete = "off";
    ime.spellcheck = false;
    ime.tabIndex = -1;
    ime.style.cssText = "position:fixed;opacity:0;pointer-events:none;resize:none;padding:0;border:0;width:2px;height:20px;top:0;left:0;font:16px monospace";
    canvas.after(ime);
    const oldTabIndex = canvas.getAttribute("tabindex");
    canvas.tabIndex = 0;
    let dpr = 1, raf = 0, last = performance.now(), route = "/", composing = false;
    let mediaDpr, lastHash = location.hash;
    const schedule = () => { if (!raf && !controller.signal.aborted) raf = requestAnimationFrame(draw); };

    function draw(now) {
        raf = 0;
        const ptr = reserve("meta", 44);
        if (!e.mosaic_web_tick_and_encode(handle, Math.min(0.1, (now - last) / 1000), ptr, 11))
            throw new Error("Failed to encode Mosaic frame");
        last = now;
        // Copy metadata before any allocation or WASM call can grow memory.
        const [n, bytes, pixels, cursorStart, routeStart, wants, x, y, w, h, again] =
            new Float32Array(e.memory.buffer, ptr, 11);
        const wordsPtr = reserve("words", n * 4), poolPtr = reserve("pool", bytes), pixelPtr = reserve("pixels", pixels);
        if (!e.mosaic_web_copy_frame(handle, wordsPtr, n, poolPtr, bytes, pixelPtr, pixels))
            throw new Error("Invalid Mosaic frame lengths");
        const memory = e.memory.buffer, pool = new Uint8Array(memory, poolPtr, bytes);
        renderer.draw(new Float32Array(memory, wordsPtr, n), pool, new Uint8Array(memory, pixelPtr, pixels), dpr);
        canvas.style.cursor = decoder.decode(pool.subarray(cursorStart, routeStart));
        route = decoder.decode(pool.subarray(routeStart));
        if (location.hash === lastHash && route !== (lastHash.slice(1) || "/")) {
            location.hash = route;
            lastHash = location.hash;
        }
        if (wants) {
            const rect = canvas.getBoundingClientRect();
            Object.assign(ime.style, {
                left: `${rect.left + x}px`, top: `${rect.top + y}px`,
                width: `${Math.max(w, 1)}px`, height: `${Math.max(h, 1)}px`,
            });
            if (document.activeElement === canvas) ime.focus({ preventScroll: true });
        } else if (document.activeElement === ime) canvas.focus({ preventScroll: true });
        if (again) schedule();
    }

    function resize() {
        const { width, height } = canvas.getBoundingClientRect();
        dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(width * dpr));
        canvas.height = Math.max(1, Math.round(height * dpr));
        e.mosaic_web_push_resize(handle, width, height, dpr);
        mediaDpr?.removeEventListener("change", resize);
        mediaDpr = matchMedia(`(resolution: ${dpr}dppx)`);
        mediaDpr.addEventListener("change", resize, { once: true });
        schedule();
    }
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    on(window, "resize", resize);
    const setDarkMode = dark => { e.mosaic_web_push_theme(handle, dark ? 1 : 0); schedule(); };
    on(theme, "change", () => setDarkMode(theme.matches));
    const syncHash = () => { lastHash = location.hash; send(e.mosaic_web_push_route, lastHash); schedule(); };
    on(window, "hashchange", syncHash);
    const pos = ev => {
        const r = canvas.getBoundingClientRect();
        return [ev.clientX - r.left, ev.clientY - r.top];
    };
    on(canvas, "pointermove", ev => {
        if (!ev.isPrimary) return;
        e.mosaic_web_push_pointer_move(handle, ...pos(ev)); schedule();
    });
    on(canvas, "pointerleave", ev => {
        if (ev.isPrimary && !canvas.hasPointerCapture(ev.pointerId)) {
            e.mosaic_web_push_pointer_move(handle, -1, -1); schedule();
        }
    });
    on(canvas, "pointerdown", ev => {
        if (!ev.isPrimary) return;
        ev.preventDefault();
        canvas.setPointerCapture(ev.pointerId);
        const wants = e.mosaic_web_push_pointer_down(handle, ...pos(ev), ev.button + 1, ev.timeStamp / 1000);
        // Keep this synchronous for the iOS virtual keyboard, including touch pointers.
        (wants ? ime : canvas).focus({ preventScroll: true });
        schedule();
    });
    for (const type of ["pointerup", "pointercancel"]) on(canvas, type, ev => {
        if (!ev.isPrimary) return;
        if (type === "pointercancel") e.mosaic_web_push_pointer_up(handle, -1, -1, 1);
        else e.mosaic_web_push_pointer_up(handle, ...pos(ev), ev.button + 1);
        if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
        schedule();
    });
    on(canvas, "wheel", ev => {
        const factor = ev.deltaMode === 1 ? -1 : ev.deltaMode === 2 ? -canvas.clientHeight / 48 : -1 / 48;
        if (e.mosaic_web_push_wheel(handle, ...pos(ev), factor * ev.deltaX, factor * ev.deltaY)) ev.preventDefault();
        schedule();
    }, { passive: false });

    function tap(code) {
        e.mosaic_web_push_key_down(handle, code, 0);
        e.mosaic_web_push_key_up(handle, code);
        schedule();
    }
    for (const target of [canvas, ime]) {
        on(target, "keydown", ev => {
            if (composing || ev.isComposing || ev.keyCode === 229) return;
            const code = keycode(ev);
            if (!code) return;
            const mods = +ev.shiftKey | ((ev.ctrlKey || ev.metaKey) ? 2 : 0) | (ev.altKey ? 4 : 0);
            const used = e.mosaic_web_push_key_down(handle, code, mods);
            if (used && (keys.has(ev.key) || mods & 2 || target === canvas)) ev.preventDefault();
            schedule();
        });
        on(target, "keyup", ev => {
            const code = keycode(ev);
            if (code) e.mosaic_web_push_key_up(handle, code);
        });
    }
    on(window, "blur", () => {
        composing = false;
        ime.value = "";
        send(e.mosaic_web_push_preedit, "");
        e.mosaic_web_blur(handle);
        schedule();
    });
    let committed = null;
    on(ime, "compositionstart", () => { composing = true; committed = null; });
    on(ime, "compositionupdate", ev => { send(e.mosaic_web_push_preedit, ev.data || ""); schedule(); });
    on(ime, "compositionend", ev => {
        composing = false;
        send(e.mosaic_web_push_preedit, "");
        if (ev.data) send(e.mosaic_web_push_text_input, ev.data);
        // Some engines emit a final insertText in the same event turn.
        committed = ev.data;
        setTimeout(() => { committed = null; }, 0);
        ime.value = "";
        schedule();
    });
    on(ime, "beforeinput", ev => {
        if (composing || ev.isComposing) return;
        const code = { deleteContentBackward: 8, deleteContentForward: 127, insertLineBreak: 13, insertParagraph: 13 }[ev.inputType];
        if (code) { ev.preventDefault(); tap(code); }
    });
    on(ime, "input", ev => {
        if (composing || ev.isComposing) return;
        // Composition commits were sent by compositionend.
        if (ime.value && ime.value !== committed && !/composition/i.test(ev.inputType)) send(e.mosaic_web_push_text_input, ime.value);
        ime.value = "";
        schedule();
    });
    resize(); setDarkMode(theme.matches); syncHash();
    return {
        version: e.mosaic_web_version(), renderer: renderer.kind, setDarkMode,
        get route() { return route; },
        setDslSource(src) {
            const ok = send(e.mosaic_web_set_source, src ?? "");
            if (ok) { setDarkMode(theme.matches); syncHash(); }
            return Boolean(ok);
        },
        navigate(path) { send(e.mosaic_web_push_route, path); schedule(); },
        destroy() {
            if (controller.signal.aborted) return;
            controller.abort(); observer.disconnect(); mediaDpr.removeEventListener("change", resize);
            cancelAnimationFrame(raf); ime.remove();
            if (oldTabIndex === null) canvas.removeAttribute("tabindex");
            else canvas.setAttribute("tabindex", oldTabIndex);
            renderer.destroy(); e.mosaic_web_destroy(handle);
            for (const { ptr, size } of buffers.values()) e.blood_free(ptr, size);
        },
    };
}
