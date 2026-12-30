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
 * 7  BOX: the stroke. Painted items: the first word of the paint, its operations, 1 if it can glow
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

/** Frames that a surface waits to be of use again before it goes. */
export const PATIENCE = 30;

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
        const w = exact ? width : Math.ceil(width / 64) * 64, h = exact ? height : Math.ceil(height / 64) * 64;
        const at = this.#idle.findIndex(s => s.format === format && s.width === w && s.height === h);
        return at < 0 ? this.#make(format, w, h) : this.#idle.splice(at, 1)[0];
    }
    give(surface) {
        if (!surface) return;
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
