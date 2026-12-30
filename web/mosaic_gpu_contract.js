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
