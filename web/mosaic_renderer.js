// Draws decoded frames. A resident engine draws them whole on the visible canvas, from the lists
// that `Compositor` makes. Without one a 2D canvas draws, with a GPU driver for the glass and lit
// quads if there is any. Paths are built with the rotation of their shape, but filled without it:
// paints stay where they are when a shape turns.
import {
    UPLOAD_QUAD_BATCH, DRAW_QUAD_BATCH, RELEASE_QUAD_BATCH, DRAW_SURFACE, PUSH_FOREGROUND_SURFACE, PUSH_CONTOUR_CLIP,
    BACKDROP, CLEAR, GLYPH_UPLOAD, IMAGE, IMAGE_UPLOAD, POP_CLIP, POP_FOREGROUND, POP_LAYER,
    PUSH_CLIP, PUSH_FOREGROUND, PUSH_LAYER, SHAPE, TEXT, FrameDecoder,
} from "./mosaic_stream.js";
import { css, encode, isNative, maskAlpha, packPaint, paintWith, placesOf, solidOf } from "./mosaic_paint.js";
import { drawText, fontCss, inkBox, inkRun, lineBounds } from "./mosaic_text.js";
import {
    BOX_FLOATS, COVER, GLASS, ITEMS, ITEM_WORDS, MAX_BOXES, PAGE_SLOTS, PAINT, PAINTED, QUADS,
    SCRATCH_HEIGHT, SCRATCH_WIDTH, checkBackend, pageSize,
} from "./mosaic_gpu_contract.js";
import { alignCrop, blurLevel, openWebGpu } from "./mosaic_web.js";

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

const isBox = s => packBox(s) !== null;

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

/** Bytes of atlas that stay. A frame that shows more than fits gets pages that are gone after it. */
export const ATLAS_BYTES = 12 << 20;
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
    #scratch = null;
    /** Sprites on the scratch canvas that are not in their pages yet, and where the next one goes. */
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
        const ctx = this.context, x = this.#x, y = this.#y;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, width, height);
        ctx.clip();
        draw(ctx, x - piece.dx, y - piece.dy);
        ctx.restore();
        this.#moves.push({ from: [x, y], page: piece.page, x: piece.x, y: piece.y, width, height });
        this.#x += width;
        this.#row = Math.max(this.#row, height);
        this.#width = Math.max(this.#width, this.#x);
    }

    /** The context that sprites are drawn with. Also measures text. */
    get context() {
        // Keep the same accelerated rasterizer even after repeated small WebGPU atlas reads.
        return this.#scratch ??= newCanvas(SCRATCH_WIDTH, SCRATCH_HEIGHT).getContext("2d",
            this.#engine.kind === "webgpu" ? { willReadFrequently: false } : undefined);
    }

    /** Sends what was drawn to the pages. */
    flush() {
        if (this.#moves.length) {
            const width = this.#width, height = this.#y + this.#row;
            this.#engine.stamp(this.#scratch.canvas, width, height, this.#moves);
            this.#scratch.clearRect(0, 0, width, height);
            this.#stats.uploads++;
            this.#stats.uploadedPixels += width * height;
            this.#moves.length = 0;
        }
        this.#x = this.#y = this.#row = this.#width = 0;
    }

    begin() { this.#frame++; }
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
    /** Forgets everything, when what the sprites look like changed. */
    clear() {
        this.#moves.length = 0;
        this.#scratch?.clearRect(0, 0, SCRATCH_WIDTH, SCRATCH_HEIGHT);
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
    const outline = JSON.stringify([s.geometry, s.radii, s.exps, s.rotation, s.start, s.sweep, s.cap, s.join, s.miter,
        s.evenOdd, s.contours, s.geometry || s.rotation ? [s.rect[2], s.rect[3]] : 0]);
    const add = (paint, offset, width, edges, reach, rest) => {
        plan.reach = Math.max(plan.reach, reach);
        plan.parts.push({
            paint, solid: solidOf(paint), offset, width, edges, reach, dx: 0, dy: 0, sigma: 0, dark: false, ...rest,
            key: JSON.stringify([outline, offset, width, edges, rest?.sigma]),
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
        const inks = plan.parts.filter(({ sigma }) => !sigma);
        const [l, t, w, h] = around(s, Math.max(1, ...inks.map(({ reach }) => reach))), r = l + w, b = t + h;
        if (members.length && !(l < x1 && r > x0 && t < y1 && b > y0)) break;
        const box = [Math.min(x0, l), Math.min(y0, t), Math.max(x1, r), Math.max(y1, b)];
        if (Math.max(box[2] - box[0], box[3] - box[1]) * dpr > ICON_SIZE) break;
        [x0, y0, x1, y1] = box;
        parts += inks.length;
    }
    if (parts < 2) return null;
    const colors = members.map(({ plan }) => plan.parts.map(({ key, paint, solid, sigma }) =>
        !sigma && [key, solid ?? [paint.kind, paint.space, paint.extend, paint.stops]]));
    const places = iconPlaces(members, []);
    return {
        members, places, box: [x0 - x, y0 - y, x1 - x0, y1 - y0],
        plan: { x: 0, y: 0, w: 0, h: 0, seen: -2, still: false, sprite: null, a: 0, b: 0 },
        key: JSON.stringify([places.map(v => Math.round(v * STILL_STEPS)), colors]),
    };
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
    /** Layers that are open, the page first: `{ target, pass, drawn, clips }`. */
    #surfaces = [];
    #batch = null;
    #moved = 0;
    #calm = true;
    #room = floats => {
        const at = 4 * this.#wordCount;
        this.#words = grown(this.#words, at, floats);
        this.#wordCount += floats / 4;
        return { out: this.#words, at };
    };

    /** Whether something was drawn in a hurry, and another frame would show it better. */
    unsettled = false;
    stats = { frames: 0, passes: 0, draws: 0, items: 0, snaps: 0, sprites: 0, evictions: 0, uploads: 0, uploadedPixels: 0, atlasBytes: 0 };

    /** `media` has the uploaded `images` and `glyphs`, which outlive an engine. */
    constructor(media, reduce) {
        this.#media = media;
        this.#reduce = reduce;
    }

    get engine() { return this.#engine; }
    /** Goes on with another engine, or with the same one after it lost everything. */
    set engine(engine) {
        this.#engine = engine;
        this.#atlas = engine && new Atlas(engine, this.stats);
        this.#batches.clear();
        for (const image of this.#media.images.values()) image.picture = null;
    }
    /** What sprites look like has changed. */
    refresh() { this.#atlas?.clear(); }

    // ---- frames ----

    draw(words, pool, pixels, width, height, dpr) {
        const records = legacyMaterials(this.#decoder.read(words, pool), message => this.#reduce(message));
        this.unsettled = false;
        if (!this.#engine || this.#engine.isLost()) {
            // There will be a frame for the next engine, but uploads only come once.
            for (const s of records) if (s.op === IMAGE_UPLOAD || s.op === GLYPH_UPLOAD) this.#keep(s, pixels);
            return records.filter(s => s.op === TEXT).map(s => s.said ??= saidBy(s));
        }
        if (dpr !== this.#dpr) this.refresh();
        this.#width = width;
        this.#height = height;
        this.#dpr = dpr;
        this.#frame++;
        this.#wordCount = this.#itemCount = this.#moved = 0;
        this.#passes = [];
        this.#surfaces = [];
        this.#atlas.begin();
        this.#open(null);
        const texts = [], runs = new SnapshotRuns(), layers = [];
        let behind = null;
        for (let i = 0; i < records.length; i++) {
            const s = records[i];
            switch (s.op) {
            case SHAPE:
                if (this.#icon(records, i)) i += s.icon.members.length - 1;
                else this.#shape(s);
                break;
            case TEXT:
                this.#text(s);
                texts.push(s.said ??= saidBy(s));
                break;
            case PUSH_CLIP: this.#pushClip(s); break;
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
                if (s.behind && !runs.shares(s, layers.length)) {
                    // Later glass of the run may look at any part of what is here now.
                    if (this.#surface.pass.draws.length) this.#next();
                    behind = this.#surface.pass;
                } else if (!s.behind) runs.shares(s, layers.length);
                this.#glass(s, null, s.behind ? behind : null);
                break;
            case PUSH_LAYER:
            case PUSH_FOREGROUND:
                layers.push(s);
                this.#open({ layer: true });
                if (s.bounds) this.#pushClip({ rect: s.bounds, radii: SHARP, exps: ROUND_EXPS, rotation: 0, inverted: 0 });
                break;
            case POP_LAYER:
            case POP_FOREGROUND: {
                if (!layers.length) throw new RangeError("Unbalanced Mosaic layers");
                const layer = layers.pop(), { target } = this.#close();
                runs.leave(layers.length);
                if (s.op === POP_FOREGROUND) this.#glass(layer, target, null);
                else this.#layer(layer, target);
                break;
            }
            case IMAGE: this.#image(s); break;
            case IMAGE_UPLOAD:
            case GLYPH_UPLOAD: this.#keep(s, pixels); break;
            }
        }
        if (layers.length) throw new RangeError("Unbalanced Mosaic layers");
        this.#close();
        this.#atlas.flush();
        this.#engine.render({
            width, height, dpr, words: this.#words, wordCount: this.#wordCount,
            items: this.#items, itemCount: this.#itemCount, passes: this.#passes,
        });
        this.#atlas.end();
        this.#calm = !this.#moved;
        this.stats.frames++;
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
        const all = { x0: 0, y0: 0, x1: this.#width, y1: this.#height, first: 0, count: 0, soft: [] };
        // The page keeps what the last frame left there, unless its stream clears it.
        this.#surfaces.push({ target, pass: { target, clear: target && [0, 0, 0, 0], snaps: [], draws: [] }, drawn: [], clips: [all] });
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
        surface.pass = { target: surface.target, clear: null, snaps: [], draws: [] };
        surface.drawn.length = 0;
        this.#batch = null;
    }

    // ---- quads ----

    /**
     * Adds the item that was put together, over the pixels that the clip leaves of `x0`, `y0`, `x1`
     * and `y1`. `page` is the one of its sprite, and `picture` what its paint shows.
     */
    #emit(kind, page, x0, y0, x1, y1, picture = null) {
        const clip = this.#clip, item = this.#item;
        x0 = Math.max(x0, clip.x0);
        y0 = Math.max(y0, clip.y0);
        x1 = Math.min(x1, clip.x1);
        y1 = Math.min(y1, clip.y1);
        if (x0 >= x1 || y0 >= y1) return;
        let batch = this.#batch, slot = 0;
        if (batch && (batch.kind !== kind || batch.picture !== picture)) batch = null;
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
        const item = this.#item;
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
    }

    // ---- records ----

    #clear(color) {
        const { pass, drawn, clips } = this.#surface, alpha = Math.min(1, Math.max(0, color[3])), item = this.#item;
        const level = v => Math.round(encode(Math.min(1, Math.max(0, v))) * 255) / 255 * alpha;
        const flat = [level(color[0]), level(color[1]), level(color[2]), alpha];
        if (clips.length === 1) {
            pass.draws.length = drawn.length = 0;
            pass.clear = flat;
            this.#batch = null;
            return;
        }
        // Streams clear before anything else, so this only has to be right for colors without alpha.
        item[4] = COVER.ALL;
        item.set(flat, 24);
        this.#emit(ITEMS, null, 0, 0, this.#width, this.#height);
    }

    #pushClip({ rect, radii, exps, rotation, inverted }) {
        const outer = this.#clip, dpr = this.#dpr, [x, y, w, h] = rect;
        const inner = { x0: outer.x0, y0: outer.y0, x1: outer.x1, y1: outer.y1, first: outer.first, count: outer.count, soft: outer.soft };
        const left = x * dpr, top = y * dpr, right = (x + w) * dpr, bottom = (y + h) * dpr;
        this.#surface.clips.push(inner);
        if (!inverted) {
            const [hx, hy] = halfExtent({ rect, rotation }), cx = (left + right) / 2, cy = (top + bottom) / 2;
            // Rounding of the sum must not add a row.
            inner.x0 = Math.max(inner.x0, Math.floor(cx - hx * dpr + EPSILON));
            inner.y0 = Math.max(inner.y0, Math.floor(cy - hy * dpr + EPSILON));
            inner.x1 = Math.min(inner.x1, Math.ceil(cx + hx * dpr - EPSILON));
            inner.y1 = Math.min(inner.y1, Math.ceil(cy + hy * dpr - EPSILON));
            const whole = v => Math.abs(v - Math.round(v)) < EPSILON;
            if (!rotation && radii.every(r => r <= 0) && whole(left) && whole(top) && whole(right) && whole(bottom)) return;
            // Nothing shows inside, so nothing asks for the words.
            if (inner.x0 >= inner.x1 || inner.y0 >= inner.y1) return;
        }
        const old = 4 * outer.first, more = 16, { at } = this.#room(16 * outer.count + more), out = this.#words;
        out.copyWithin(at, old, old + 16 * outer.count);
        const to = at + 16 * outer.count, soft = Math.max(...radii, 0) * dpr;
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
        inner.first = at / 4;
        inner.count = outer.count + 1;
        inner.soft = [...outer.soft, rotation || inverted ? null : [left, top, right, bottom, soft]];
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

    #shape(s) {
        const { rect } = s, x = rect[0], y = rect[1], w = rect[2], h = rect[3], dpr = this.#dpr;
        let plan = s.plan ??= planShape(s, isBox(s));
        if (plan.w !== w || plan.h !== h) plan = s.plan = planShape(s, plan.box);
        const cx = (x + w / 2) * dpr, cy = (y + h / 2) * dpr, ex = (plan.hx + plan.reach) * dpr, ey = (plan.hy + plan.reach) * dpr;
        if (this.#hidden(cx - ex, cy - ey, cx + ex, cy + ey)) return;
        if (plan.box) {
            this.#box(s, cx, cy);
            return;
        }
        this.#stands(plan, x, y, w, h);
        for (const part of plan.parts) {
            if (part.sigma) this.#shadow(s, plan, part);
            else if (part.analytic && !plan.still) this.#analytic(s, part, cx, cy);
            else this.#outline(s, plan, part);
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
        const { rect, fill: { color }, strokes: [stroke] } = s, dpr = this.#dpr, item = this.#item;
        const hx = rect[2] / 2 * dpr, hy = rect[3] / 2 * dpr, edge = stroke?.paint.color;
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
    #analytic(s, part, cx, cy) {
        const { rect, radii, exps, rotation, geometry } = s, dpr = this.#dpr, item = this.#item, { offset } = part;
        const hx = Math.max(0, rect[2] / 2 + offset), hy = Math.max(0, rect[3] / 2 + offset);
        this.unsettled = true;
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
        const hollow = part.width && !geometry && !rotation ? Math.ceil((round + pad + part.width) * dpr) + 1 : 0;
        this.#ink(part, rect, null, Math.floor(cx - (ex + pad) * dpr), Math.floor(cy - (ey + pad) * dpr),
            Math.ceil(cx + (ex + pad) * dpr), Math.ceil(cy + (ey + pad) * dpr), hollow);
    }

    /** An outline as the browser draws it. A box only needs its corners, and one row and column between. */
    #outline(s, plan, part) {
        const { rect, radii } = s, dpr = this.#dpr, { phase, reach } = part, steps = plan.still ? STILL_STEPS : MOVING_STEPS;
        const left = (rect[0] + part.dx) * dpr, top = (rect[1] + part.dy) * dpr;
        const mx = plan.still ? 0 : Math.round(left * steps) / steps - left, my = plan.still ? 0 : Math.round(top * steps) / steps - top;
        if (Math.abs(mx) + Math.abs(my) > 1 / STILL_STEPS) this.unsettled = true;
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
            const key = `${part.key}|${width}x${height}|${a},${b},${c},${d}`;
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
            const key = `${part.key}|${w.toFixed(2)}|${h.toFixed(2)}`;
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
        const key = `${fontCss(font)}|${font.spacing}|${style}|${text}`, known = this.#atlas.find(key);
        if (known) return known;
        const [left, top, right, bottom] = lineBounds(this.#atlas.context, font, text, dpr);
        const sprite = this.#atlas.make(key, right - left, bottom - top, colored, (ctx, x, y) => {
            ctx.setTransform(dpr, 0, 0, dpr, x - left, y - top);
            ctx.fillStyle = style;
            inkRun(ctx, { x: 0, y: 0, rotation: 0, font, lines: [{ text, x: 0, baseline: 0 }], glyphs: [] }, null, dpr);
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

    /** Glass over what `source` shows, or over what is below it. `pass` is the one to look in front of. */
    #glass(s, source, pass) {
        const dpr = this.#dpr, [left, top, w, h] = around(s, 1);
        if (this.#hidden(left * dpr, top * dpr, (left + w) * dpr, (top + h) * dpr)) return;
        this.#reduce(missingEffect(s, true));
        const { x, y, width, height } = backdropCrop(s, this.#width, this.#height, dpr), { reduction, sigma } = blurLevel(s.sigma * dpr);
        if (!pass) {
            // Glass that looks past everything drawn in this pass can look before it starts.
            if (!source && overlaps(this.#surface.drawn, x, y, x + width, y + height)) this.#next();
            pass = this.#surface.pass;
        }
        const from = source ?? this.#surface.target;
        let snap = pass.snaps.find(o => o.source === from && o.x === x && o.y === y && o.width === width && o.height === height &&
            o.reduction === reduction && o.sigma === sigma);
        if (!snap) {
            snap = { source: from, x, y, width, height, reduction, sigma };
            pass.snaps.push(snap);
            this.stats.snaps++;
        }
        const draw = this.#special(GLASS, s, left * dpr, top * dpr, (left + w) * dpr, (top + h) * dpr);
        if (draw) draw.snap = snap;
        s.overlay ??= { rect: s.rect, radii: s.radii, exps: s.exps, rotation: s.rotation, geometry: 0, shadows: [],
            strokes: s.border ? [s.border] : [], fill: s.tint[3] > 0 ? { kind: 1, color: s.tint } : null };
        s.overlay.plan ??= planShape(s.overlay, false);
        if (s.overlay.plan.parts.length) this.#shape(s.overlay);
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

    /** Puts a finished layer on the one below. */
    #layer({ opacity, masks }, target) {
        const dpr = this.#dpr, width = this.#width, height = this.#height, alpha = Math.min(1, Math.max(0, opacity));
        if (!alpha) return;
        this.#picture({ rect: [0, 0, width / dpr, height / dpr], uv: [0, 0, 1, 1] }, alpha, true);
        if (!masks.length) {
            this.#item[4] = COVER.ALL;
            this.#emit(PAINTED, null, 0, 0, width, height, target);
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
    }
}

const EPSILON = 1 / 256, ENDLESS = 1 << 20;
const SHARP = [0, 0, 0, 0], ROUND_EXPS = [2, 2, 2, 2];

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

function overlaps(rects, x0, y0, x1, y1) {
    for (let i = 0; i < rects.length; i += 4)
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
    onReduced = () => {}, initGpu, forceBackend = "auto", onRestore = () => {}, onCanvas = () => {},
} = {}) {
    if (!["auto", "canvas", ...Object.keys(openers)].includes(forceBackend))
        throw new TypeError(`Unknown Mosaic backend ${forceBackend}`);
    const reduced = new Set(), media = { images: new Map(), glyphs: new Map(), revision: 0 };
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
            onRestored(engine) {
                if (disposed || engine !== compositor.engine) return;
                clearTimeout(timer);
                compositor.engine = engine;
                onRestore();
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
            if (engine) return;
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

        for (const s of legacyMaterials(decoder.read(words, pool), reduce)) {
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
        dispose() {
            disposed = true;
            gpu?.dispose();
        },
    };
}

// Temporary compatibility path for drivers that cannot consume resident surface words.
// Preserve group boundaries and paint the exterior through an inverse clip after capture.
function legacyMaterials(records, reduce) {
    if (!records.some(s => s.op >= DRAW_SURFACE)) return records;
    const out = [];
    for (const s of records) {
        if (s.op < DRAW_SURFACE) { out.push(s); continue; }
        if (s.op === PUSH_CONTOUR_CLIP) {
            reduce("Contour clips use bounding boxes on this backend.");
            out.push({ ...s, op: PUSH_CLIP });
            continue;
        }
        const foreground = s.op === PUSH_FOREGROUND_SURFACE;
        const shape = { ...s, op: SHAPE, geometry: s.geometry === 2 ? 0 : s.geometry, sweep: 2 * Math.PI, start: 0, cap: 0 };
        const m = s.material;
        if (s.geometry === 2 || s.medium || s.spills.length || (m && (!s.glass || m[0] >= 8 || m[7])) ||
            s.glass?.transmission.slice(0, 3).some(x => x !== 1))
            reduce("Surface lighting, transmission, contours and spill are unavailable on this backend.");
        if (s.glass) {
            const glass = { ...shape, ...s.glass, op: foreground ? PUSH_FOREGROUND : BACKDROP,
                profile: m[0], bezel: m[1], gloss: m[3], easePx: m[9], tint: [0, 0, 0, 0], border: null };
            if (!foreground) out.push(glass);
            if (s.shadows.length) {
                out.push({ ...shape, op: PUSH_CLIP, inverted: true }, { ...shape, fill: null, strokes: [] }, { op: POP_CLIP });
                shape.shadows = [];
            }
            if (foreground) out.push(glass);
        }
        if (shape.fill || shape.strokes.length || shape.shadows.length) out.push(shape);
    }
    return out;
}
