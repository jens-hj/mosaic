// Reader for the frames that packages/mosaic_web/stream.blood writes. Every record starts with its
// opcode and its length in words, header included. Lengths, counts and offsets are two 16-bit
// limbs, low first, because an f32 word is only exact up to 2^24.

import { QUAD_FLOATS } from "./mosaic_gpu_contract.js";

/** Version of the module's exports, frame metadata and records that these files speak. */
export const ABI_VERSION = 5;
export const META_WORDS = 23;

export const CLEAR = 1, SHAPE = 2, TEXT = 3, PUSH_CLIP = 4, POP_CLIP = 5, PUSH_LAYER = 6,
    POP_LAYER = 7, BACKDROP = 8, IMAGE = 9, PUSH_FOREGROUND = 10, POP_FOREGROUND = 11,
    IMAGE_UPLOAD = 12, GLYPH_UPLOAD = 13, MEASURE = 14,
    UPLOAD_QUAD_BATCH = 15, DRAW_QUAD_BATCH = 16, RELEASE_QUAD_BATCH = 17,
    TEXT_MASK = 18, OPEN_URL = 19, COPY_TEXT = 20;

const HEADER_WORDS = 3;
const decoder = new TextDecoder("utf-8", { fatal: true });

class Reader {
    /** Bytes of the pool that the strings of the record came from, as `[from, to)`. */
    from = Infinity;
    to = 0;
    /** Where the record says where things are, if anyone asks: a word, the array it went to, and its place there. */
    places = null;

    constructor(words, pool, start = 0, end = words.length) {
        this.words = words;
        this.pool = pool;
        this.move(start, end);
    }
    /** Points this reader at another part of the words, so that one can read a whole frame. */
    move(start, end) {
        this.i = start;
        this.end = end;
        this.from = Infinity;
        this.to = 0;
    }
    word() {
        if (this.i >= this.end) throw new RangeError("Truncated Mosaic record");
        return this.words[this.i++];
    }
    size() {
        const low = this.word(), high = this.word(), size = low + high * 65536;
        if (!Number.isInteger(low) || !Number.isInteger(high) || low < 0 || high < 0 || low > 65535 || high > 65535)
            throw new RangeError("Invalid Mosaic length");
        return size;
    }
    /** As many items as the count before them says. Each is at least a word long. */
    list(read) {
        const n = this.size();
        if (n > this.end - this.i) throw new RangeError("Invalid Mosaic item count");
        const items = [];
        for (let k = 0; k < n; k++) items.push(read(this));
        return items;
    }
    quad() { return [this.word(), this.word(), this.word(), this.word()]; }
    /** Notes that `values`, just read, can change without anything else in the record. */
    movable(values) {
        if (this.places) for (let k = 0; k < values.length; k++) this.places.push(this.i - values.length + k, values, k);
        return values;
    }
    key() {
        return BigInt(this.size()) | BigInt(this.size()) << 32n;
    }
    string() {
        const start = this.size(), length = this.size();
        if (start + length > this.pool.length) throw new RangeError("Invalid Mosaic UTF-8 span");
        this.from = Math.min(this.from, start);
        this.to = Math.max(this.to, start + length);
        return decoder.decode(this.pool.subarray(start, start + length));
    }
    outline() {
        return { rect: this.movable(this.quad()), radii: this.quad(), exps: this.quad(), rotation: this.word() };
    }
    paint() {
        const kind = this.word();
        if (!kind) return null;
        if (kind === 1) return { kind, color: this.quad() };
        if (kind === 8) return { kind, layers: this.list(paintLayer) };
        const coords = this.movable(this.quad());
        if (kind === 7) return { kind, coords, cols: this.word(), rows: this.word(), space: this.word(),
            colors: this.list(quad) };
        if (kind > 8) throw new RangeError(`Unknown Mosaic paint ${kind}`);
        return { kind, coords, space: this.word(), extend: this.word(),
            stops: this.list(paintStop) };
    }
    stroke() {
        return { width: this.word(), offset: this.word(), edges: this.word(), paint: this.paint() };
    }
    font() {
        return { size: this.word(), weight: this.word(), italic: this.word(), spacing: this.word(),
            family: this.string() };
    }
    shape() {
        const shape = this.outline();
        shape.geometry = this.word();
        if (shape.geometry === 1) {
            shape.start = this.word();
            shape.sweep = this.word();
            shape.cap = this.word();
        }
        if (shape.geometry === 2) {
            shape.cap = this.word();
            shape.join = this.word();
            shape.miter = this.word();
            shape.evenOdd = this.word();
            shape.contours = this.list(contour);
        }
        shape.fill = this.paint();
        shape.strokes = this.list(stroke);
        shape.shadows = this.list(shadow);
        return shape;
    }
    text() {
        return {
            x: this.word(), y: this.word(), rotation: this.word(), font: this.font(),
            width: this.word(), height: this.word(), paint: this.paint(),
            lines: this.list(line),
            glyphs: this.list(glyph),
        };
    }
    mask() {
        return { rect: this.quad(), key: this.key(), uv: this.quad(), opacity: this.word(),
            inverted: this.word(), luminance: this.word(), composite: this.word(), paint: this.paint() };
    }
    backdrop() {
        return {
            ...this.outline(), behind: this.word(), sigma: this.word(), scale: this.word(),
            translate: [this.word(), this.word()],
            bezel: this.word(), thickness: this.word(), index: this.word(), dispersion: this.word(),
            profile: this.word(),
            displacement: { amplitude: this.word(), width: this.word(), power: this.word(), kind: this.word() },
            kernel: { kind: this.word(), strength: this.word() }, programs: this.word(),
            gloss: this.word(),
            // Four vec4 slots per light, ready for the GPU.
            lights: this.list(light),
            tint: this.quad(), border: this.word() ? this.stroke() : null, easePx: this.word(),
        };
    }
    record(op) {
        switch (op) {
        case CLEAR: return { color: this.quad() };
        case SHAPE: return this.shape();
        case TEXT: return this.text();
        case PUSH_CLIP: return { ...this.outline(), inverted: this.word() };
        case PUSH_LAYER: {
            const opacity = this.word(), bounded = this.word(), bounds = this.quad();
            return { opacity, bounds: bounded ? bounds : null, masks: this.list(mask) };
        }
        case BACKDROP:
        case PUSH_FOREGROUND: return this.backdrop();
        case IMAGE: return { key: this.key(), rect: this.quad(), uv: this.quad(), rotation: this.word() };
        case IMAGE_UPLOAD:
        case GLYPH_UPLOAD: return { key: this.key(), width: this.word(), height: this.word(),
            offset: Number(this.key()), length: Number(this.key()) };
        case UPLOAD_QUAD_BATCH: {
            const id = this.key(), revision = this.key(), count = this.size();
            if (count * QUAD_FLOATS !== this.end - this.i) throw new RangeError("Invalid Mosaic quad count");
            const instances = this.words.subarray(this.i, this.end);
            this.i = this.end;
            return { id, revision, count, instances };
        }
        case DRAW_QUAD_BATCH: return {
            id: this.key(), revision: this.key(), bounds: this.quad(),
            origin: [this.word(), this.word()], lightPos: [this.word(), this.word()],
            lightColor: this.quad(), groutColor: this.quad(),
            lightHeight: this.word(), ambient: this.word(), time: this.word(), progress: this.word(),
            bevel: this.word(), gloss: this.word(), shadowOffset: [this.word(), this.word()], bloom: this.word(),
        };
        case RELEASE_QUAD_BATCH: return { id: this.key() };
        case TEXT_MASK: return { key: this.key(), width: this.size(), height: this.size(),
            font: this.font(), text: this.string() };
        case OPEN_URL: return { id: this.key(), url: this.string(), newTab: Boolean(this.word()) };
        case COPY_TEXT: return { id: this.key(), text: this.string() };
        case MEASURE: return { font: this.font(), text: this.string() };
        case POP_CLIP: case POP_LAYER: case POP_FOREGROUND: return {};
        default: throw new RangeError(`Unknown Mosaic record ${op}`);
        }
    }
}

const quad = r => r.quad(), stroke = r => r.stroke(), mask = r => r.mask();
const paintLayer = r => ({ blend: r.word(), opacity: r.word(), paint: r.paint() });
const paintStop = r => ({ at: r.word(), color: r.quad() });
const point = r => [r.word(), r.word()];
const contour = r => ({ closed: r.word(), points: r.list(point) });
const shadow = r => ({ props: r.quad(), color: r.quad() });
const line = r => ({ text: r.string(), x: r.word(), baseline: r.word(), width: r.word() });
const glyph = r => ({ key: r.key(), rect: r.quad() });
const light = r => {
    const out = [];
    for (let i = 0; i < 16; i++) out.push(r.word());
    return r.movable(out);
};

/** Words of the record at `at`, header included. */
function recordSize(reader, at) {
    const { words } = reader;
    reader.move(at + 1, Math.min(at + HEADER_WORDS, words.length));
    const size = reader.size();
    if (size < HEADER_WORDS || at + size > words.length) throw new RangeError("Invalid Mosaic record size");
    return size;
}

function readRecord(reader, at, size) {
    const op = reader.words[at];
    reader.move(at + HEADER_WORDS, at + size);
    const record = reader.record(op);
    if (reader.i !== reader.end) throw new RangeError("Mosaic record is longer than its content");
    record.op = op;
    return record;
}

export function* decodeCommands(words, pool) {
    const reader = new Reader(words, pool);
    for (let i = 0; i < words.length;) {
        const size = recordSize(reader, i);
        yield readRecord(reader, i, size);
        i += size;
    }
}

/** Records that carry data only once, or a view of the module's memory. */
const passing = new Set([IMAGE_UPLOAD, GLYPH_UPLOAD, MEASURE, UPLOAD_QUAD_BATCH, RELEASE_QUAD_BATCH, TEXT_MASK, OPEN_URL, COPY_TEXT]);

/**
 * Decodes frame after frame, and keeps the objects of the records that did not change. Those that
 * only moved are the same objects with other places: rectangles, the coordinates of paints and the
 * lights of glass are updated in them. What a renderer worked out from the rest of a record stays
 * true for as long as it gets the same object, and a frame that scrolls makes next to none. The
 * records are valid until the next call.
 */
export class FrameDecoder {
    #bits = new Uint32Array(0);
    #pool = new Uint8Array(0);
    #poolLength = 0;
    #records = [];
    /** By record: its first word, its length, the bytes that its strings span, and its places. */
    #starts = [];
    #sizes = [];
    #from = [];
    #to = [];
    #places = [];
    #count = 0;

    /** Records of the last frame that were decoded anew. */
    decoded = 0;

    #same(n, words, bits, at, size, changedFrom, changedTo) {
        if (n >= this.#count || this.#sizes[n] !== size || passing.has(words[at])) return false;
        if (this.#from[n] < changedTo && this.#to[n] > changedFrom) return false;
        const old = this.#bits, start = this.#starts[n], places = this.#places[n];
        if (old[start] !== bits[at]) return false;
        let next = 0, moved = false;
        for (let k = HEADER_WORDS; k < size; k++) {
            const place = places[next] === k;
            if (place) next += 3;
            if (old[start + k] === bits[at + k]) continue;
            if (!place) return false;
            moved = true;
        }
        if (moved) for (let k = 0; k < places.length; k += 3) places[k + 1][places[k + 2]] = words[at + places[k]];
        return true;
    }

    /** The records of a frame, in an array that the next call uses again. */
    read(words, pool) {
        const bits = new Uint32Array(words.buffer, words.byteOffset, words.length), reader = new Reader(words, pool);
        const records = this.#records;
        // The strings hardly ever change, and then most often one of them.
        let changedFrom = 0, changedTo = Infinity;
        const shared = Math.min(pool.length, this.#poolLength);
        while (changedFrom < shared && pool[changedFrom] === this.#pool[changedFrom]) changedFrom++;
        if (pool.length === this.#poolLength) {
            changedTo = shared;
            while (changedTo > changedFrom && pool[changedTo - 1] === this.#pool[changedTo - 1]) changedTo--;
        }
        let n = 0;
        this.decoded = 0;
        try {
            for (let i = 0; i < words.length; n++) {
                const size = recordSize(reader, i);
                if (!this.#same(n, words, bits, i, size, changedFrom, changedTo)) {
                    reader.places = [];
                    const record = records[n] = readRecord(reader, i, size);
                    // A text has its place in the record itself.
                    if (record.op === TEXT) reader.places.unshift(i + HEADER_WORDS, record, "x", i + HEADER_WORDS + 1, record, "y");
                    for (let k = 0; k < reader.places.length; k += 3) reader.places[k] -= i;
                    this.#places[n] = reader.places;
                    this.#from[n] = reader.from;
                    this.#to[n] = reader.to;
                    this.decoded++;
                }
                this.#starts[n] = i;
                this.#sizes[n] = size;
                i += size;
            }
        } catch (error) {
            // Half of a frame is nothing to compare the next one with.
            this.#count = this.#poolLength = 0;
            throw error;
        }
        this.#count = n;
        records.length = n;
        if (this.#bits.length < bits.length) this.#bits = new Uint32Array(Math.ceil(bits.length * 1.25));
        this.#bits.set(bits);
        if (this.#pool.length < pool.length) this.#pool = new Uint8Array(Math.ceil(pool.length * 1.25));
        this.#pool.set(pool);
        this.#poolLength = pool.length;
        return records;
    }
}

const noPool = new Uint8Array();

/** Reads the frame metadata of `mosaic_web_tick_and_encode`. */
export function decodeMeta(words) {
    const reader = new Reader(words, noPool, 0, META_WORDS);
    return {
        words: reader.size(), pool: reader.size(), pixels: reader.size(),
        cursor: reader.size(), route: reader.size(), unmeasured: reader.size(), routeIndex: reader.size(),
        redraw: reader.word() !== 0, wake: reader.word(), wantsText: reader.word() !== 0,
        caret: reader.quad(), diagnosticsChanged: reader.word() !== 0, calls: reader.word(),
    };
}
