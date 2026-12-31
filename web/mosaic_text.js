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

export function setFont(ctx, font, face = fontCss(font)) {
    ctx.font = face;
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
    let previous, metrics;
    for (const { font, text } of runs) {
        if (!previous || previous.family !== font.family || previous.size !== font.size || previous.weight !== font.weight ||
            previous.italic !== font.italic || previous.spacing !== font.spacing) {
            setFont(ctx, font);
            metrics = ctx.measureText("");
            previous = font;
        }
        const { fontBoundingBoxAscent, fontBoundingBoxDescent } = metrics;
        // Printable ASCII already has one code unit per grapheme. Keep measuring
        // each prefix as a whole so kerning and ligatures retain their advances.
        const clusters = /^[ -~]*$/.test(text) ? text : Array.from(segmenter.segment(text), s => s.segment);
        out.push(fontBoundingBoxAscent, fontBoundingBoxDescent, clusters.length % 65536, Math.floor(clusters.length / 65536));
        let chunk = "", length = 0, before = 0;
        for (const cluster of clusters) {
            chunk += cluster;
            const width = ctx.measureText(chunk).width;
            out.push(cluster.length === 1 ? 1 : Array.from(cluster).length, width - before);
            before = width;
            if (++length === CHUNK || /\s$/.test(cluster)) [chunk, length, before] = ["", 0, 0];
        }
    }
    return new Float32Array(out);
}

/** Fills the lines and glyphs of a run, turned about its origin, in the fill style of `target`. */
export function inkRun(target, run, glyphs, dpr) {
    target.save();
    if (run.rotation) {
        target.translate(run.x, run.y);
        target.rotate(run.rotation);
        target.translate(-run.x, -run.y);
    }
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
    target.restore();
}

/** Box that the paint of a run fills. */
export const inkBox = run => run.glyphs.length ? glyphBounds(run) : [run.x, run.y, run.width, run.height];

/**
 * Whole pixels around the ink of `text` drawn at 0, 0 at `dpr`, as left, top, right and bottom. Sets
 * the font of `ctx`. The ink of a font that does not say how far it goes lies within its size.
 */
export function lineBounds(ctx, font, text, dpr, face) {
    setFont(ctx, font, face);
    const m = ctx.measureText(text), far = (value, instead) => Number.isFinite(value) ? value : instead;
    const left = -far(m.actualBoundingBoxLeft, font.size), right = far(m.actualBoundingBoxRight, m.width + font.size);
    const top = -far(m.actualBoundingBoxAscent, 1.5 * font.size), bottom = far(m.actualBoundingBoxDescent, font.size);
    // Smoothing reaches into the next pixel.
    return [Math.floor(left * dpr) - 2, Math.floor(top * dpr) - 2, Math.ceil(right * dpr) + 2, Math.ceil(bottom * dpr) + 2];
}

/** Draws a run of finished lines, or of uploaded glyphs, at its origin. `scratch` makes canvases. */
export function drawText(ctx, run, glyphs, dpr, scratch) {
    const box = inkBox(run);
    // Letters reach over the box of their run, so paint a font size more on every side.
    const pad = run.font.size || 0;
    const area = [box[0] - pad, box[1] - pad, box[2] + 2 * pad, box[3] + 2 * pad];
    if (!run.glyphs.length && (!run.rotation || run.paint?.kind === 1)) {
        paintWith(ctx, run.paint, box, area, dpr, () => inkRun(ctx, run, glyphs, dpr));
        return;
    }
    // The paint keeps its place when the run turns, so color the finished ink instead.
    for (const { op } of brushes(ctx, run.paint, box, area, dpr)) {
        const layer = scratch();
        inkRun(layer, run, glyphs, dpr);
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

/**
 * Coverage of `req.text` as `width` by `height` tightly packed bytes, one per logical pixel, with the
 * ink centered and shrunk uniformly if needed. The font is `req.font`, or `fontFamily`,
 * `fontWeight` and `fontSize`. `ink`, also as `inkX`, `inkY`, `inkW` and `inkH`, bounds the bytes that
 * are not zero, and is all zero without any.
 */
export function rasterTextMask(req, canvas = document.createElement("canvas")) {
    const { width, height, text } = req;
    const font = req.font ?? { family: req.fontFamily, weight: req.fontWeight, size: req.fontSize, italic: 0, spacing: 0 };
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > 16384 || height > 16384 || width * height > 16777216)
        throw new RangeError("Invalid Mosaic text mask extent");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    setFont(ctx, font);
    const m = ctx.measureText(text);
    const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
    const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    if (w > 0 && h > 0) {
        // Match mosaic_text_raster_mask: fit the ink, not the advance or line box.
        const fit = Math.min(1, width / w, height / h);
        const x = Math.round((width - w * fit) / 2), y = Math.round((height - h * fit) / 2);
        ctx.setTransform(fit, 0, 0, fit, x, y);
        ctx.fillText(text, m.actualBoundingBoxLeft, m.actualBoundingBoxAscent);
    }
    const { data } = ctx.getImageData(0, 0, width, height), alpha = new Uint8Array(width * height);
    let left = width, top = height, right = 0, bottom = 0;
    for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
        if (!(alpha[i] = data[4 * i + 3])) continue;
        if (x < left) left = x;
        if (x >= right) right = x + 1;
        if (y < top) top = y;
        bottom = y + 1;
    }
    const ink = right ? [left, top, right - left, bottom - top] : [0, 0, 0, 0];
    const [inkX, inkY, inkW, inkH] = ink;
    return { alpha, ink, inkX, inkY, inkW, inkH };
}

/**
 * Says whether the font of a mask is there. Asks the browser to load it if not, and calls `retry`
 * once it arrived or failed. A mask is kept for good, so it must not be made with a stand-in.
 */
export function fontGate(fonts, retry) {
    const asked = new Map();
    return ({ font, text }) => {
        const css = fontCss(font), key = `${css}\n${text}`;
        if (!fonts?.check || asked.get(key) || fonts.check(css, text)) return true;
        if (!asked.has(key)) {
            asked.set(key, false);
            const settle = () => {
                asked.set(key, true);
                retry();
            };
            fonts.load(css, text).then(settle, settle);
        }
        return false;
    };
}
