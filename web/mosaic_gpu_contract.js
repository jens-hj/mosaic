// What the renderer and the GPU drivers agree on. There are two ways to draw.
//
// A resident engine owns the visible canvas and gets a whole frame at once, see `Frame`. A blitting
// driver only helps a 2D canvas, for pages whose canvas cannot be had, and for drivers from
// elsewhere. Its rules come first.
//
// Both GPU drivers render to the transparent canvas passed to their factory.
// Resize takes physical pixels. Draw targets and geometry are logical pixels.
// Each draw clears transparent and finishes synchronously for a Canvas2D blit.
// cropRect is { x, y, width, height, stamp } in source pixels. The stamp
// identifies immutable content shared by consecutive backdrop draws.
// Box attributes are rect, sRGB fill, sRGB stroke, radius/exponent/ellipse/stroke width.
export const BOX_FLOATS = 16, MAX_BOXES = 512, QUAD_FLOATS = 16;

/**
 * @typedef {object} GpuBackend
 * @property {"webgpu"|"webgl2"} kind
 * @property {{quadBatches:boolean, easedRim:boolean}} capabilities
 * @property {(w:number,h:number,dpr:number)=>void} resize
 * @property {(boxes:Float32Array,targetW:number,targetH:number,dpr:number)=>void} drawBoxes
 * @property {(cmd:object,sourceCanvas:object,cropRect:object,targetW:number,targetH:number,dpr:number)=>void} drawBackdrop
 * @property {(id:bigint,revision:bigint,instances:Float32Array,count:number)=>void} uploadQuadBatch
 * @property {(cmd:object,targetW:number,targetH:number,dpr:number)=>void} drawQuadBatch
 * @property {(id:bigint)=>void} releaseQuadBatch
 * @property {()=>boolean} isLost
 * @property {()=>void} dispose
 *
 * Upload consumes a borrowed WASM view before returning and replaces any
 * revision of id. A draw with no matching (id, revision) must not show stale
 * instances. The host replays all live uploads when a device is replaced.
 */
export function checkBackend(backend) {
    if (!["webgpu", "webgl2"].includes(backend?.kind) ||
        typeof backend.capabilities?.quadBatches !== "boolean" ||
        typeof backend.capabilities?.easedRim !== "boolean")
        throw new TypeError("Invalid Mosaic GPU backend capabilities");
    for (const name of ["resize", "drawBoxes", "drawBackdrop", "uploadQuadBatch",
        "drawQuadBatch", "releaseQuadBatch", "isLost", "dispose"]) {
        if (typeof backend[name] !== "function") throw new TypeError(`Missing Mosaic GPU method ${name}`);
    }
    const caps = backend.capabilities;
    if (caps.lightSpill && !caps.surfaces) throw new TypeError("Mosaic spill requires surface support");
    for (const name of [...(caps.surfaces ? ["drawSurface"] : []),
        ...(caps.contours ? ["uploadContour", "releaseContour", "pushContourClip", "popClip"] : [])]) {
        if (typeof backend[name] !== "function") throw new TypeError(`Missing Mosaic GPU method ${name}`);
    }
    return backend;
}

/**
 * A resident engine draws items: quads whose fragments work out how much of them a shape covers. An
 * item takes `ITEM_WORDS` words of four floats, all in device pixels from the top left:
 *
 * 0  the pixels it may touch: left, top, right, bottom
 * 1  how it covers (one of `COVER`), the slot of its page, the first word of its clips, their number
 * 2  BOX, ROUND, ELLIPSE: center and half size. Sprites: where they go, and how much is stretched in
 * 3  BOX: radius, exponent, 1 for an ellipse, stroke width. ROUND: radii. Sprites: place in the page,
 *    and the column and row that repeat where they are stretched
 * 4  ROUND: exponents. SMOOTH: texels per pixel, and the size in the page
 * 5  ROUND, ELLIPSE: cosine, sine, and half the width of a stroke along the outline, or 0 to fill it
 * 6  color, premultiplied sRGB. BOX: the fill, not premultiplied
 * 7  BOX: the stroke. Painted items: the first word of the paint, its operations, 1 if it can glow.
 *    Fragment fills: the first word of the per-instance parameters
 *
 * A clip takes `CLIP_WORDS`: center and half size, radii, exponents, then cosine, sine and 1 to keep
 * what is outside. A paint is a list of operations, see `packPaint`.
 */
export const ITEM_WORDS = 8, CLIP_WORDS = 4;
/** BOX is a fill with a stroke inside. MASK and COLOR are sprites pixel by pixel, SMOOTH is filtered. */
export const COVER = { BOX: 0, MASK: 1, SMOOTH: 2, ROUND: 3, ELLIPSE: 4, COLOR: 5, ALL: 6 };
/** Atlas pages that one draw can look at. */
export const PAGE_SLOTS = 4;
/** Size of the pages with coverage. Those with colors have fewer texels, for the same 2 MiB. */
export const PAGE_WIDTH = 2048, PAGE_HEIGHT = 1024, COLOR_PAGE_WIDTH = 1024, COLOR_PAGE_HEIGHT = 512;
export const pageSize = color => color ? [COLOR_PAGE_WIDTH, COLOR_PAGE_HEIGHT] : [PAGE_WIDTH, PAGE_HEIGHT];
/** Canvas that sprites are drawn on before they go to the atlas. */
export const SCRATCH_WIDTH = 2048, SCRATCH_HEIGHT = 512;

/** Operations of a paint. The gradients have the numbers of their kinds in the stream. */
export const PAINT = { SOLID: 1, LINE: 2, RADIAL: 4, ANGULAR: 5, DIAMOND: 6, MESH: 7, PICTURE: 8, PUSH: 9, POP: 10 };

/** Kinds of `Draw`. */
export const ITEMS = 0, PAINTED = 1, QUADS = 2, GLASS = 3;

/**
 * @typedef {object} Snap A copy of what a surface shows, for glass to look at
 * @property {?object} source layer to copy, or null for the page
 * @property {number} x @property {number} y @property {number} width @property {number} height
 * @property {number} reduction @property {number} sigma both like `blurLevel` gives them
 *
 * @typedef {object} Draw
 * @property {number} kind
 * @property {number} first @property {number} count items, for ITEMS and PAINTED
 * @property {object[]} pages by slot @property {?object} picture image or layer for PAINT.PICTURE
 * @property {object} [fragment] device program for an analytic ITEMS draw
 * @property {?object} record decoded DRAW_QUAD_BATCH or BACKDROP
 * @property {number[]} area left, top, right and bottom of the pixels that may change
 * @property {number} clips first word of the clips @property {number} clipCount
 * @property {?Snap} snap for GLASS
 *
 * @typedef {object} Pass Takes `snaps`, then draws on one surface without looking at any other
 * @property {?object} target layer, or null for the page
 * @property {?number[]} clear premultiplied color, or null to draw over what is there
 * @property {Snap[]} snaps @property {Draw[]} draws
 *
 * @typedef {object} Frame
 * @property {number} width @property {number} height @property {number} dpr
 * @property {Float32Array} words @property {number} wordCount clips and paints
 * @property {Float32Array} items @property {number} itemCount
 * @property {Pass[]} passes
 *
 * @typedef {object} Engine
 * @property {(source:string,lanes:number)=>Promise<object>} compileFragment prepares a trusted app function for this device
 * @property {"webgpu"|"webgl2"} kind
 * @property {(color:boolean)=>object} createPage texture of coverage, or of colors
 * @property {(page:object)=>void} dropPage
 * @property {(canvas:object,width:number,height:number,moves:object[])=>void} stamp copies sprites from
 *     the canvas to pages, each `{ from: [x, y], page, x, y, width, height }`
 * @property {(width:number,height:number,bytes:Uint8Array)=>object} createPicture premultiplied RGBA
 * @property {(picture:object)=>void} dropPicture
 * @property {(id:bigint,revision:bigint,instances:Float32Array,count:number)=>void} uploadQuadBatch
 * @property {(id:bigint)=>void} releaseQuadBatch
 * @property {(frame:Frame)=>void} render
 * @property {()=>boolean} isLost @property {()=>void} dispose
 */

/** Union of the device pixels that may contain light in addition to the page color. */
export function includeLight(target, [left, top, right, bottom]) {
    const box = target.lightBounds ??= [target.width, target.height, 0, 0];
    box[0] = Math.min(box[0], Math.floor(left));
    box[1] = Math.min(box[1], Math.floor(top));
    box[2] = Math.max(box[2], Math.ceil(right));
    box[3] = Math.max(box[3], Math.ceil(bottom));
}

/** Small clear crops of one opaque source can share a row in one render target. Each lens still
 * clamps to its own texels. Keep the row within the minimum texture limit and bound unused space. */
export const CROP_SLOTS = 12;
export function packCrops(snaps) {
    if (snaps.length < 2) return;
    let row, slot, pixels, count = 0;
    for (const part of snaps) {
        const { width, height } = part;
        if (part.source || part.sigma || width > 192 || height > 192) {
            snaps[count++] = part;
            continue;
        }
        const area = width * height;
        if (!row || row.parts.length === CROP_SLOTS || row.width + width > 2048 ||
            (row.width + width) * Math.max(row.height, height) > 1.5 * (pixels + area)) {
            row = { x: 0, y: 0, width, height, sigma: 0, reduction: 1, source: null, parts: [part] };
            slot = count;
            snaps[count++] = part;
            pixels = area;
            continue;
        }
        snaps[slot] = row;
        part.offset = row.width;
        row.parts.push(part);
        row.width += width;
        row.height = Math.max(row.height, height);
        pixels += area;
    }
    snaps.length = count;
}

/** Source origin and size of each instance in a row of captures. */
export function cropRects(row) {
    const rects = new Float32Array(row.parts.length * 4);
    row.parts.forEach(({ x, y, width, height }, i) => rects.set([x, y, width, height], 4 * i));
    return rects;
}

/** Frames that a surface waits to be of use again before it goes. */
export const PATIENCE = 30;
/** Size of a side of a pooled texture, in texels. */
export const pooledExtent = size => Math.ceil(size / 64) * 64;

/**
 * Textures to draw to that frames take turns with. `make(format, width, height)` returns an object
 * with at least these three, or null, and `free` takes one that nobody asked for in a while.
 */
export class SurfacePool {
    #make;
    #free;
    #idle = [];
    #frame = 0;

    constructor(make, free) {
        this.#make = make;
        this.#free = free;
    }
    /** One of at least this size, or of exactly this size. What it shows is left over. */
    borrow(format, width, height, exact = false) {
        // Glass that moves needs a little more or less each frame.
        const w = exact ? width : pooledExtent(width), h = exact ? height : pooledExtent(height);
        const at = this.#idle.findIndex(s => s.format === format && s.width === w && s.height === h);
        return at < 0 ? this.#make(format, w, h) : this.#idle.splice(at, 1)[0];
    }
    /** Reclaim matching crops before any scratch allocations can overwrite them. A hit removes
     * the pass boundary too, when there is nothing else to capture at that point. */
    captures(passes) {
        let previous;
        for (const pass of passes) {
            let ready = true;
            for (const snap of pass.snaps) {
                const i = snap.stamp ? this.#idle.findIndex(s => s.stamp === snap.stamp) : -1;
                if (i < 0) { ready = false; continue; }
                snap.cached = true;
                this.attach(snap, this.#idle.splice(i, 1)[0]);
            }
            if (previous && ready && pass.snaps.length && pass.snaps[0].stamp && !pass.clear) {
                for (const draw of pass.draws) previous.draws.push(draw);
                pass.draws = [];
            } else previous = pass;
        }
    }
    attach(snap, surface) {
        snap.surface = surface;
        if (snap.parts) for (const part of snap.parts) {
            part.surface = surface;
            part.region = [part.x, part.y, part.width, part.height];
        }
        const r = snap.reduction;
        snap.region = [snap.x / r, snap.y / r, Math.ceil(snap.width / r), Math.ceil(snap.height / r)];
    }
    releaseCapture(snap) {
        this.give(snap.surface, snap.stamp);
        snap.surface = null;
        if (snap.parts) for (const part of snap.parts) part.surface = null;
    }
    give(surface, stamp = null) {
        if (!surface) return;
        surface.stamp = stamp;
        surface.used = this.#frame;
        this.#idle.push(surface);
    }
    /** Ends a frame. */
    tidy() {
        const idle = this.#idle;
        for (let i = idle.length; i--;) if (idle[i].used < this.#frame - PATIENCE) this.#free(idle.splice(i, 1)[0]);
        this.#frame++;
    }
}

/**
 * ABI 6 resident surface draw. Draw.first is a vec4 index into Frame.words. Coordinates
 * are logical px except write/read bounds (device LTRB) and atlas UVs (normalized).
 * All spans are absolute vec4 indices, never byte offsets. Missing spans are [0,0].
 * The planner takes draw.snap BEFORE scheduling the spill, shadow, face and trim.
 *
 * @typedef {object} MaterialBackend
 * @property {{surfaces:boolean,contours:boolean,lightSpill:boolean}} capabilities
 * @property {(id:bigint,revision:bigint,record:object)=>void} uploadContour
 * @property {(id:bigint)=>void} releaseContour
 * @property {(record:object,sourceCanvas:?object,cropRect:?object,w:number,h:number,dpr:number)=>void} drawSurface
 * @property {(record:object)=>void} pushContourClip paired with popClip()
 * @property {()=>void} popClip
 */
export const SURFACE = 4;
export const SURFACE_WORDS = 20, LIGHT_WORDS = 4, SPILL_WORDS = 5;
export const SURFACE_SLOT = Object.freeze({
    write: 0, read: 1, rect: 2, radii: 3, exps: 4,
    // rotation, geometry, flags, atlas page (-1 absent)
    outline: 5, uv: 6, // local xy scale and bias
    material: 7, // 3 vec4, last is recess shadow, ease, caustic, reserved
    glass: 10, // 19 scalars in wire order and one zero
    medium: 15, // plane and transmission, 2 vec4
    inner: 17, // inner atlas page (-1 absent), outer and inner physical px/local unit, DPR
    lights: 18, // direct start, count, spill start, count
    paint: 19, // paint start, op count, clip start, count
});
// A spill's fifth word is its paint start, operation count, 0, 0. Atlas RGBA8 encodes
// ((R + 256*G) - 32768)/8 physical px and normalize(BA/127.5 - 1), using byte values.
export function packSurface(out, first, record, params) {
    if (!Number.isSafeInteger(first) || first < 0 || first >= 2 ** 24 ||
        out.length < 4 * (first + SURFACE_WORDS)) throw new RangeError("Invalid Mosaic surface span");
    const put = (slot, values) => out.set(values, 4 * (first + SURFACE_SLOT[slot]));
    out.fill(0, first * 4, (first + SURFACE_WORDS) * 4);
    for (const key of ["rect", "radii", "exps", "material"]) if (record[key]) put(key, record[key]);
    for (const key of ["write", "read", "uv", "lights", "paint"]) if (params[key]) put(key, params[key]);
    put("outline", [record.rotation, record.geometry, record.flags, params.page ?? -1]);
    put("inner", [params.innerPage ?? -1, params.scale ?? 1, params.innerScale ?? 1, params.dpr]);
    const g = record.glass, m = record.medium;
    if (g) put("glass", [g.behind, g.sigma, g.scale, ...g.translate, g.thickness, g.index, g.dispersion,
        g.displacement.amplitude, g.displacement.width, g.displacement.power, g.displacement.kind,
        g.kernel.kind, g.kernel.strength, g.programs, ...g.transmission]);
    if (m) put("medium", [...m.plane, ...m.transmission]);
    return first + SURFACE_WORDS;
}
