// Text on a canvas. The module lays text out with the widths measured here, and `drawText` puts
// the finished lines where it says, so what is measured has to be what is drawn.
import { brushes, paintWith } from "./mosaic_paint.js";

const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|math|system-ui|ui-[a-z-]+)$/;
/** Graphemes measured as one string. A pair of letters is only as wide as the two together. */
const CHUNK = 64;

const family = name => GENERIC.test(name) || /^(["']).*\1$/.test(name) ? name : JSON.stringify(name);

export function fontCss(font) {
    const names = font.family.split(",").map(s => s.trim()).filter(Boolean).map(family);
    return `${font.italic ? "italic " : ""}${font.weight} ${font.size}px ${names.join(", ") || "sans-serif"}`;
}

function setFont(ctx, font) {
    ctx.font = fontCss(font);
    ctx.letterSpacing = `${font.spacing}px`;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.direction = "ltr";
}

/**
 * Measures `runs`, each `{ font, text }`, with a 2D context. Returns what
 * `mosaic_web_supply_measures` takes: per run the ascent, the descent and the number of graphemes
 * as two limbs, then the scalars and the advance of every grapheme.
 */
export function measureRuns(ctx, runs, segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })) {
    const out = [];
    for (const { font, text } of runs) {
        setFont(ctx, font);
        const { fontBoundingBoxAscent, fontBoundingBoxDescent } = ctx.measureText("");
        const clusters = Array.from(segmenter.segment(text), s => s.segment);
        out.push(fontBoundingBoxAscent, fontBoundingBoxDescent, clusters.length % 65536, Math.floor(clusters.length / 65536));
        let chunk = "", length = 0, before = 0;
        for (const cluster of clusters) {
            chunk += cluster;
            const width = ctx.measureText(chunk).width;
            out.push(Array.from(cluster).length, width - before);
            before = width;
            if (++length === CHUNK || /\s$/.test(cluster)) [chunk, length, before] = ["", 0, 0];
        }
    }
    return new Float32Array(out);
}

/** Draws a run of finished lines, or of uploaded glyphs, at its origin. `scratch` makes canvases. */
export function drawText(ctx, run, glyphs, dpr, scratch) {
    const ink = target => {
        if (run.lines.length) setFont(target, run.font);
        for (const line of run.lines) {
            const x = run.x + line.x, y = run.y + line.baseline;
            // Whole pixels keep unrotated text sharp.
            if (run.rotation) target.fillText(line.text, x, y);
            else target.fillText(line.text, Math.round(x * dpr) / dpr, Math.round(y * dpr) / dpr);
        }
        for (const { key, rect: [x, y, w, h] } of run.glyphs) {
            const mask = glyphs.get(key);
            if (mask) target.drawImage(mask, run.x + x, run.y + y, w, h);
        }
    };
    const turn = target => {
        target.translate(run.x, run.y);
        target.rotate(run.rotation);
        target.translate(-run.x, -run.y);
    };
    const box = run.glyphs.length ? glyphBounds(run) : [run.x, run.y, run.width, run.height];
    // Letters reach over the box of their run, so paint a font size more on every side.
    const pad = run.font.size || 0;
    const area = [box[0] - pad, box[1] - pad, box[2] + 2 * pad, box[3] + 2 * pad];
    if (!run.glyphs.length && (!run.rotation || run.paint?.kind === 1)) {
        paintWith(ctx, run.paint, box, area, dpr, () => {
            if (run.rotation) turn(ctx);
            ink(ctx);
        });
        return;
    }
    // The paint keeps its place when the run turns, so color the finished ink instead.
    for (const { op } of brushes(ctx, run.paint, box, area, dpr)) {
        const layer = scratch();
        layer.save();
        turn(layer);
        ink(layer);
        layer.restore();
        layer.globalCompositeOperation = "source-in";
        const { style } = brushes(layer, run.paint, box, area, dpr).find(b => b.op === op);
        layer.fillStyle = style;
        layer.fillRect(0, 0, layer.canvas.width / dpr, layer.canvas.height / dpr);
        ctx.save();
        ctx.globalCompositeOperation = op;
        ctx.drawImage(layer.canvas, 0, 0, layer.canvas.width / dpr, layer.canvas.height / dpr);
        ctx.restore();
    }
}

function glyphBounds({ x, y, glyphs }) {
    const left = Math.min(...glyphs.map(g => g.rect[0])), top = Math.min(...glyphs.map(g => g.rect[1]));
    return [x + left, y + top, Math.max(...glyphs.map(g => g.rect[0] + g.rect[2])) - left,
        Math.max(...glyphs.map(g => g.rect[1] + g.rect[3])) - top];
}

/** One logical pixel per A8 sample. Align the ink's top left to the bitmap
 * origin and report the bounds of actual coverage, including clipping. */
export function rasterTextMask({ width, height, text, font }, canvas = document.createElement("canvas")) {
    if (!width || !height || width > 16384 || height > 16384 || width * height > 16777216)
        throw new RangeError("Invalid Mosaic text mask extent");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    setFont(ctx, font);
    const metrics = ctx.measureText(text);
    ctx.fillText(text, metrics.actualBoundingBoxLeft, metrics.actualBoundingBoxAscent);
    const { data } = ctx.getImageData(0, 0, width, height);
    const alpha = new Uint8Array(width * height);
    let left = width, top = height, right = 0, bottom = 0;
    for (let i = 0; i < alpha.length; i++) {
        alpha[i] = data[4 * i + 3];
        if (!alpha[i]) continue;
        const x = i % width, y = Math.floor(i / width);
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = y + 1;
    }
    const ink = right ? [left, top, right - left, bottom - top] : [0, 0, 0, 0];
    return { alpha, ink };
}
